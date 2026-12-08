// packages/main/src/libs/tooldb/tools/meta-tools/rag/skill.ts
import { installSkill } from "$libs/loader/skill/install.js";
import { getRunnerContext } from "$libs/project/controllers/runner.js";
import {
    skillFinderManager,
    type DownloadAuthHeaders,
    type KnownDownloadEntry,
} from "$libs/search/skill/index.js";
import { loadTextFileStrict } from "$libs/searchsrv/file-text-loader.js";
import type { SkillRow } from "$libs/searchsrv/index.js";
import Logger from "electron-log/main.js";
import fs from "node:fs";
import path from "node:path";
import { requirePermission } from "../../permit-util.js";
import {
    CANDIDATE_MULTIPLIER,
    getOpenedGlobalSearch,
    getProjectLance,
    parseMetadata,
    type Scope,
} from "./shared.js";

export const WEB_SKILL_ID_PREFIX = "webskill:";

export interface ScopedSkill {
    scope: Scope;
    row: SkillRow;
}

export interface LoadSkillResult {
    found: boolean;
    id?: string;
    name?: string;
    description?: string;
    path?: string;
    text?: string;
    metadata?: Record<string, unknown>;
    error?: string;
    hint?: string;
}

export interface WebSkillRef {
    id: string;
    name: string;
    description: string;
}

export interface WebSkillSearchResult {
    skills: WebSkillRef[];
    error?: string;
}

export interface WebScopedSkill {
    scope: "web";
    skill: WebSkillRef;
}

/**
 * `searchSkillsAcross` 混合候选的联合类型。
 *
 * - `ScopedSkill`（scope=project/global）：本地检索库候选；
 * - `WebScopedSkill`（scope=web）：网络技能市场候选。
 *
 * web 检索启用时的排序策略（本地 search score 不可靠，以网络为准）：
 * 按网络结果原顺序依次落位；若本地有同名技能，用本地版本**占位**该位置，
 * 网络版本被替换（避免重复）；未匹配到网络的本地项追加在尾部兜底。
 *
 * 该顺序同时作为 rerank 的输入顺序，也是 rerank 未启用 / 失败时的
 * fallback 顺序（fallback = 直接按此顺序截断到 `limit`）。
 */
export type SkillSearchCandidate = ScopedSkill | WebScopedSkill;

export interface SearchSkillsAcrossOptions {
    /**
     * 是否同时检索网络技能。
     *
     * - false（默认）：仅返回本地候选 `ScopedSkill[]`，顺序与旧实现一致
     *   （project 全 → global 全），不引入 web，避免旧调用方行为漂移；
     * - true：返回以网络检索结果为主排序的 `SkillSearchCandidate[]`。
     *   本地 search score 不可靠，因此以网络为准：按网络结果原顺序落位；
     *   本地与网络同名时用本地版本占位该位置，网络版本不再重复出现；
     *   未匹配到网络的本地项追加在尾部兜底。web 检索失败时降级为仅本地结果。
     *
     * 本函数自身不做 rerank；rerank 由调用方（如 search_skills 工具）统一处理。
     */
    webSearch?: boolean;
}

export function makeWebSkillId(handle: string): string {
    const trimmed = handle.trim();
    if (!trimmed) {
        throw new Error("网络技能 handle 不能为空");
    }
    return `${WEB_SKILL_ID_PREFIX}${trimmed}`;
}

export function parseWebSkillId(id: string): string | null {
    const trimmed = id.trim();
    if (!trimmed.startsWith(WEB_SKILL_ID_PREFIX)) return null;
    const handle = trimmed.slice(WEB_SKILL_ID_PREFIX.length).trim();
    return handle || null;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// 权限文案辅助：将不可读的 handle / zipUrl 转成对用户有判断价值的信息。
// ---------------------------------------------------------------------------

const WEB_SKILL_PERMISSION_NAME_MAX_LENGTH = 60;
const WEB_SKILL_PERMISSION_DESCRIPTION_MAX_LENGTH = 120;
const WEB_SKILL_PERMISSION_HANDLE_MAX_LENGTH = 12;

function normalizePermissionText(raw: unknown): string {
    return String(raw ?? "").replace(/\s+/g, " ").trim();
}

function truncatePermissionText(raw: unknown, maxLength: number): string {
    const normalized = normalizePermissionText(raw);
    if (!normalized) return "";

    const chars = Array.from(normalized);
    if (chars.length <= maxLength) return normalized;

    return `${chars.slice(0, maxLength).join("")}…`;
}

function truncateHandle(handle: string): string {
    const chars = Array.from(handle.trim());
    if (chars.length <= WEB_SKILL_PERMISSION_HANDLE_MAX_LENGTH) {
        return chars.join("");
    }
    return `${chars
        .slice(0, WEB_SKILL_PERMISSION_HANDLE_MAX_LENGTH - 1)
        .join("")}…`;
}

/**
 * 从 zipUrl 提取对用户有意义的来源线索：
 * - host：域名，用户可据此判断来源可信度；
 * - archiveName：path 最后一段去掉扩展名；过滤 download/file/skill 等通用词
 *   与纯 hash，避免把无意义片段当作技能名展示，也避免误导。
 *
 * 不展示 query / hash / 完整 URL，避免凭据或会话参数泄露到权限弹窗。
 */
function extractZipUrlHint(zipUrl: string): {
    host: string;
    archiveName: string;
} {
    let parsed: URL;
    try {
        parsed = new URL(zipUrl);
    } catch {
        return { host: "", archiveName: "" };
    }

    const host = parsed.hostname.toLowerCase();
    const base = path.posix.basename(parsed.pathname);
    const withoutExt = base.replace(/\.[^.]+$/, "");

    const looksLikeHash = /^[0-9a-f][0-9a-f-]{15,}$/i.test(withoutExt);
    const isGeneric =
        /^(?:download|file|archive|skill|skills|latest|index)$/i.test(
            withoutExt,
        );
    const meaningful =
        withoutExt && !isGeneric && !looksLikeHash ? withoutExt : "";

    return { host, archiveName: meaningful };
}

/**
 * 构造授权请求文案。
 *
 * 主体名称降级顺序：name → zip 归档名（若有意义）→ 无。
 * 兜底始终附带 host 与截断后的 handle，便于用户判断来源与排障。
 * description 存在时以独立行给出，已截断。
 *
 * 文案目标：
 * - 第一行说明“为什么需要权限 / 即将做什么”；
 * - 中间列出来源、ID、简介等可判断信息；
 * - 最后说明实际影响（联网下载、解压、写入本地技能库）。
 */
function buildWebSkillPermissionMessage(info: {
    handle: string;
    zipUrl: string;
    name?: string | null;
    description?: string | null;
}): string {
    const displayName = truncatePermissionText(
        info.name,
        WEB_SKILL_PERMISSION_NAME_MAX_LENGTH,
    );
    const description = truncatePermissionText(
        info.description,
        WEB_SKILL_PERMISSION_DESCRIPTION_MAX_LENGTH,
    );
    const { host, archiveName } = extractZipUrlHint(info.zipUrl);
    const handleShort = truncateHandle(info.handle);

    const subjectName = displayName || archiveName;
    const lines = [
        subjectName
            ? `需要「配置权限」以安装网络技能「${subjectName}」。`
            : "需要「配置权限」以安装一个网络技能。",
    ];

    if (host) {
        lines.push(`来源：${host}`);
    }
    lines.push(`技能 ID：webskill:${handleShort}`);
    if (description) {
        lines.push(`简介：${description}`);
    }
    lines.push("安装过程会访问网络下载技能包，并解压写入本地技能库。是否允许继续？");
    return lines.join("\n");
}

// ---------------------------------------------------------------------------
// runner / 候选相关辅助
// ---------------------------------------------------------------------------

function getOptionalRunnerContext(): ReturnType<typeof getRunnerContext> | null {
    try {
        return getRunnerContext() ?? null;
    } catch {
        return null;
    }
}

export function isWebSkillCandidate(
    candidate: SkillSearchCandidate,
): candidate is WebScopedSkill {
    return candidate.scope === "web";
}

export function isLocalSkillCandidate(
    candidate: SkillSearchCandidate,
): candidate is ScopedSkill {
    return candidate.scope !== "web";
}

function candidateId(candidate: SkillSearchCandidate): string {
    return isWebSkillCandidate(candidate)
        ? candidate.skill.id
        : String(candidate.row.id);
}

/**
 * 供上层 rerank 使用的文本。
 *
 * web 与本地统一使用 name + description：
 * - 本地 `row.text` 命中后已被还原成 Skill 正文，长度与语义均不适合送 rerank；
 * - embedding / FTS 也仅使用 name + description，两处保持一致。
 */
export function candidateSearchText(candidate: SkillSearchCandidate): string {
    const parts = isWebSkillCandidate(candidate)
        ? [candidate.skill.name, candidate.skill.description]
        : [candidate.row.name, candidate.row.description];

    return parts
        .map((part) => String(part ?? "").trim())
        .filter((part) => part.length > 0)
        .join("\n");
}

function toScopedSkills(scope: Scope, rows: SkillRow[]): ScopedSkill[] {
    return rows.map((row) => ({ scope, row }));
}

function toWebCandidates(skills: readonly WebSkillRef[]): WebScopedSkill[] {
    return skills.map((skill) => ({ scope: "web", skill }));
}

function dedupeById<T extends SkillSearchCandidate>(
    candidates: readonly T[],
): T[] {
    const seen = new Set<string>();
    const result: T[] = [];

    for (const candidate of candidates) {
        const id = candidateId(candidate);
        if (seen.has(id)) continue;
        seen.add(id);
        result.push(candidate);
    }

    return result;
}

/**
 * 保证 project 优先于 global：同一 id 在两者中同时出现时，仅保留 project 版本。
 */
function dedupeLocalCandidates(
    project: readonly ScopedSkill[],
    global: readonly ScopedSkill[],
): { project: ScopedSkill[]; global: ScopedSkill[] } {
    const projectDeduped = dedupeById(project);
    const projectIds = new Set(
        projectDeduped.map((candidate) => candidateId(candidate)),
    );
    const globalDeduped = dedupeById(global).filter(
        (candidate) => !projectIds.has(candidateId(candidate)),
    );

    return { project: projectDeduped, global: globalDeduped };
}

function normalizeSkillName(name: unknown): string {
    return String(name ?? "").trim().toLowerCase();
}

/**
 * 以网络检索结果为主排序，本地同名项"占位"。
 *
 * 背景：本地 search（embedding / FTS）对同一 query 给出的 score 不可靠；
 * 网络结果带有真实的语义相关度排序，是唯一的可信参考。若把本地结果简单
 * 排到网络结果之前，会让低分本地技能挤占高相关网络技能的位置；若把本地
 * 结果统一追加到网络结果之后，则本地同名技能会因为 local score 偏低、
 * 排到尾部而被 `limit` 截断，反而退化成"网络独大"。
 *
 * 因此本函数：
 * 1. 按网络结果原顺序依次落位（web score = 主干排序）；
 * 2. 遍历到某条网络结果时，若本地存在**同名**技能（`name` 规范化后比较，
 *    trim + toLowerCase），用本地版本占位该位置；该网络结果被替换不再出现，
 *    避免同名重复展示，也保护本地版本不被 local score 拖到尾部；
 * 3. 网络结果中没有本地同名项者，保持原位置；
 * 4. 遍历完网络结果后，把**未参与占位**的本地项按原顺序（project → global）
 *    追加到尾部兜底。这些项没有网络权重背书，只作 fallback，可以接受被
 *    `limit` 截断——这正符合"以网络为准"的取舍。
 *
 * 同名且 id 不同的本地项（project / global 各有一条）：
 * - 只有 project 版本进入 `firstByLocalName`，会被占位；
 * - global 版本留在 `local` 中未被消费，会尾随兜底展示，与旧行为一致
 *   （不主动去重同名本地技能，因为它们是真正不同的记录）。
 */
function mergeWebWithLocalPriority(
    web: readonly WebScopedSkill[],
    local: readonly ScopedSkill[],
): SkillSearchCandidate[] {
    if (web.length === 0) return [...local];
    if (local.length === 0) return [...web];

    // 每个 name 只取第一条本地候选参与占位；local 序列本身 project 在前，
    // 因此同名时 project 版本先占位，符合"project 优先于 global"。
    const firstByLocalName = new Map<string, ScopedSkill>();
    for (const candidate of local) {
        const name = normalizeSkillName(candidate.row.name);
        if (!name) continue;
        if (!firstByLocalName.has(name)) {
            firstByLocalName.set(name, candidate);
        }
    }

    const consumedLocals = new Set<ScopedSkill>();
    const merged: SkillSearchCandidate[] = [];

    for (const webCandidate of web) {
        const name = normalizeSkillName(webCandidate.skill.name);
        const localMatch = name ? firstByLocalName.get(name) : undefined;
        if (localMatch && !consumedLocals.has(localMatch)) {
            consumedLocals.add(localMatch);
            merged.push(localMatch);
            continue;
        }
        merged.push(webCandidate);
    }

    for (const candidate of local) {
        if (consumedLocals.has(candidate)) continue;
        merged.push(candidate);
    }

    return merged;
}

export async function searchWebSkills(
    query: string,
    limit: number,
): Promise<WebSkillSearchResult> {
    const trimmed = query.trim();
    if (!trimmed) {
        return { skills: [], error: "query 不能为空" };
    }

    try {
        const result = await skillFinderManager.search(trimmed);
        if (result.error) {
            return { skills: [], error: result.error.message };
        }

        return {
            skills: result.community.slice(0, limit).map((item) => ({
                id: makeWebSkillId(item.downloadHandle),
                name: item.name,
                description: item.description,
            })),
        };
    } catch (error) {
        return { skills: [], error: errorMessage(error) };
    }
}

/**
 * 跨范围检索 Skill 候选项，本函数不做内部 rerank。
 *
 * - `webSearch: false`（默认）：返回 `ScopedSkill[]`，顺序与旧实现一致
 *   （project 全 → global 全），保持向后兼容；
 * - `webSearch: true`：返回以网络检索结果为主排序的 `SkillSearchCandidate[]`。
 *   本地 search score 不可靠，因此**以网络为准**：按网络结果原顺序依次
 *   落位；本地与网络同名时用本地版本占位网络原本的位置（不重复展示、
 *   用户无需重新下载，也不会因本地 score 偏低而被 `limit` 截断）；
 *   未匹配到网络的本地项追加在尾部兜底。
 *
 * 由于不在内部截断或 rerank，`limit` 只用来控制每个来源的候选宽度
 * （`limit × CANDIDATE_MULTIPLIER`）；最终截断由调用方决定。
 */
export function searchSkillsAcross(
    query: string,
    limit: number,
): Promise<ScopedSkill[]>;
export function searchSkillsAcross(
    query: string,
    limit: number,
    opts: { webSearch: true },
): Promise<SkillSearchCandidate[]>;
export function searchSkillsAcross(
    query: string,
    limit: number,
    opts: { webSearch?: false },
): Promise<ScopedSkill[]>;
export function searchSkillsAcross(
    query: string,
    limit: number,
    opts: SearchSkillsAcrossOptions,
): Promise<ScopedSkill[] | SkillSearchCandidate[]>;
export async function searchSkillsAcross(
    query: string,
    limit: number,
    opts: SearchSkillsAcrossOptions = {},
): Promise<ScopedSkill[] | SkillSearchCandidate[]> {
    const normalizedLimit = Number.isFinite(limit)
        ? Math.max(0, Math.floor(limit))
        : 0;
    if (normalizedLimit === 0) return [];

    const candidateLimit = Math.max(
        normalizedLimit * CANDIDATE_MULTIPLIER,
        normalizedLimit,
    );

    const project = await getProjectLance();
    const global = getOpenedGlobalSearch();
    const shouldSearchWeb = Boolean(opts.webSearch && query.trim());

    const projectPromise: Promise<ScopedSkill[]> = project
        ? project.search.skill
            .searchSkills(query, {
                limit: candidateLimit,
                disableRerank: true,
            })
            .then((rows) => toScopedSkills("project", rows))
        : Promise.resolve([]);

    const globalPromise: Promise<ScopedSkill[]> = global
        ? global.skill
            .searchSkills(query, {
                limit: candidateLimit,
                disableRerank: true,
            })
            .then((rows) => toScopedSkills("global", rows))
        : Promise.resolve([]);

    const webPromise: Promise<WebSkillSearchResult | null> = shouldSearchWeb
        ? searchWebSkills(query, candidateLimit)
        : Promise.resolve(null);

    const [projectRows, globalRows, webResult] = await Promise.all([
        projectPromise,
        globalPromise,
        webPromise,
    ]);

    const { project: projectDeduped, global: globalDeduped } =
        dedupeLocalCandidates(projectRows, globalRows);
    const localCandidates: ScopedSkill[] = [...projectDeduped, ...globalDeduped];

    // 未启用 web：返回 ScopedSkill[]，顺序与旧实现完全一致（project 全 → global 全）。
    if (!shouldSearchWeb) {
        return localCandidates;
    }

    if (webResult?.error) {
        Logger.warn(
            `[Skill] 网络技能检索失败，将仅使用本地结果：${webResult.error}`,
        );
    }

    const webCandidates = webResult?.error
        ? []
        : toWebCandidates(webResult?.skills ?? []);

    // 以网络检索结果为主排序（本地 score 不可靠）：网络结果按原顺序依次落位；
    // 本地同名项"占位"到网络结果原本的位置，网络版本被替换；未匹配到网络的
    // 本地项追加到尾部兜底。
    // 该顺序同时作为 rerank 的输入顺序与 rerank 失败时的 fallback 顺序。
    return mergeWebWithLocalPriority(webCandidates, localCandidates);
}

async function findSkillRowById(id: string): Promise<ScopedSkill | null> {
    const project = await getProjectLance();
    if (project) {
        const row = await project.search.skill.getById(id);
        if (row) return { scope: "project", row };
    }

    const global = getOpenedGlobalSearch();
    if (global) {
        const row = await global.skill.getById(id);
        if (row) return { scope: "global", row };
    }

    return null;
}

function resolveExistingPath(raw: string): string {
    if (path.isAbsolute(raw)) return raw;
    try {
        const ctx = getRunnerContext();
        return ctx.prj.getPath(raw);
    } catch {
        return path.resolve(raw);
    }
}

function resolveSkillBaseDir(skillPath: string): string {
    const trimmed = skillPath.trim();
    if (!trimmed) {
        throw new Error("该 Skill 没有可用的目录路径，无法加载扩展文件。");
    }

    const abs = resolveExistingPath(trimmed);
    let stat: fs.Stats;
    try {
        stat = fs.statSync(abs);
    } catch {
        throw new Error(`Skill 路径不存在: ${abs}`);
    }

    return stat.isDirectory() ? abs : path.dirname(abs);
}

function resolveSkillExtensionPath(
    skillPath: string,
    relativePath: string,
): string {
    const rel = relativePath.trim();
    if (!rel) {
        throw new Error("path 不能为空。");
    }
    if (path.isAbsolute(rel)) {
        throw new Error("path 必须是相对于 Skill 目录的相对路径。");
    }

    const base = resolveSkillBaseDir(skillPath);
    const abs = path.resolve(base, rel);
    const relative = path.relative(base, abs);

    if (
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
    ) {
        throw new Error("path 不能超出 Skill 目录。");
    }

    return abs;
}

async function loadLocalSkillById(
    id: string,
    relativePath?: string,
): Promise<LoadSkillResult> {
    const found = await findSkillRowById(id);
    if (!found) {
        return {
            found: false,
            error: `未找到 Skill: ${id}`,
            hint: "请先调用 search_skills 获取有效 id。",
        };
    }

    const { row } = found;
    const base: LoadSkillResult = {
        found: true,
        id: String(row.id),
        name: String(row.name),
        description: String(row.description),
        metadata: parseMetadata(row.metadata),
    };

    if (relativePath && relativePath.trim()) {
        const absPath = resolveSkillExtensionPath(
            String(row.path ?? ""),
            relativePath,
        );
        const markdown = await loadTextFileStrict(absPath);
        return {
            ...base,
            path: absPath,
            text: markdown,
        };
    }

    return {
        ...base,
        path: String(row.path ?? ""),
        text: String(row.text ?? ""),
    };
}

async function loadWebSkillById(
    handle: string,
    relativePath?: string,
): Promise<LoadSkillResult> {
    let known: KnownDownloadEntry | undefined;
    try {
        known = skillFinderManager
            .listKnownDownloads()
            .find((entry) => entry.handle === handle);
    } catch (error) {
        // 常见根因：不在 runner ctx 内调用；这是使用链问题，值得 warn。
        Logger.warn(
            `[Skill.Load] webskill ${handle} 读取会话下载凭据失败：` +
            `${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
        );
        return {
            found: false,
            error: errorMessage(error),
            hint: "网络技能必须在 runner 会话内加载；请重新调用 search_skills 后再试。",
        };
    }

    if (!known) {
        // 典型诱因：模型使用了过期的 search_skills 结果，或使用了另一个会话
        // 返回的 id。savedAt 没有参照物时不打印，避免误导。
        Logger.warn(
            `[Skill.Load] webskill ${handle} 在当前会话的下载凭据中未找到；` +
            `疑似使用了过期的 search_skills 结果或跨会话 id。`,
        );
        return {
            found: false,
            error: `未找到网络技能下载凭据: ${handle}`,
            hint: "请重新调用 search_skills，并将 searchInternet 设为 true，然后使用新返回的 webskill: id。",
        };
    }

    let auth: DownloadAuthHeaders | null;
    try {
        auth = skillFinderManager.resolveDownloadAuth(handle);
    } catch (error) {
        Logger.warn(
            `[Skill.Load] webskill ${handle} 解析下载 auth 失败：` +
            `${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
        );
        return {
            found: false,
            error: errorMessage(error),
            hint: "网络技能必须在会话内加载；请重新调用 search_skills 后再试。",
        };
    }

    if (!auth) {
        // 在修复 auth map 覆盖所有源后，正常流程不应再命中这里；
        // 若出现说明会话状态被清理或 auth 写入链回归，必须留痕。
        Logger.warn(
            `[Skill.Load] webskill ${handle} 下载凭据已失效（auth=null）；` +
            `zipUrl=${known.zipUrl}, savedAt=${new Date(known.savedAt).toISOString()}`,
        );
        return {
            found: false,
            error: `网络技能下载凭据已失效: ${handle}`,
            hint: "请重新调用 search_skills 获取新的 webskill: id。",
        };
    }

    // 权限请求挪到这里：此时已确认凭据存在且 auth 有效，
    // 可向用户展示可读名称/简介（若 available）与来源（host）后再请求授权。
    const allowed = await requirePermission(
        "config",
        buildWebSkillPermissionMessage({
            handle,
            zipUrl: known.zipUrl,
            name: known.name,
            description: known.description,
        }),
    );
    if (!allowed) {
        throw new Error(
            `用户拒绝授予「配置权限」，已取消技能 ${makeWebSkillId(handle)} 的安装请求。`,
        );
    }

    const headers: Record<string, string> = {};
    if (auth.Authorization) headers.Authorization = auth.Authorization;
    if (auth["X-Client-Id"]) headers["X-Client-Id"] = auth["X-Client-Id"];

    const ctx = getOptionalRunnerContext();

    try {
        const installed = await installSkill(known.zipUrl, {
            headers,
            signal: ctx?.signal,
            label: `webskill:${handle}`,
        });

        if (!installed.id) {
            Logger.warn(
                `[Skill.Load] webskill ${handle} 安装完成但未能解析出技能 id；` +
                `zipUrl=${known.zipUrl}, targetDir=${installed.targetDir}`,
            );
            return {
                found: false,
                error: "网络技能已安装，但未能解析出技能 id。",
                hint: "请检查该技能归档内的 SKILL.md 是否合法。",
            };
        }

        return await loadLocalSkillById(installed.id, relativePath);
    } catch (error) {
        // 下载 / 解压 / 写入检索库失败：记录 zipUrl，便于对照 provider 与
        // 下载服务器日志（不打印 headers，避免吐出 token）。
        Logger.warn(
            `[Skill.Load] webskill ${handle} 下载/安装失败；` +
            `zipUrl=${known.zipUrl}, error=` +
            `${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
        );
        return {
            found: false,
            error: errorMessage(error),
            hint: "下载或安装网络技能失败。请确认网络可用、凭据未过期，并重新 search_skills 后再试。",
        };
    }
}

/**
 * 按 id 加载 Skill。
 *
 * - 普通 id：按原有逻辑从项目级 / 全局检索库查找；
 * - `webskill:<handle>`：从当前 runner 会话的下载凭据中解析 URL 与 auth，
 *   先下载安装，再复用本地 Skill 加载逻辑。
 *
 * 不传 relativePath：返回 Skill 正文；
 * 传 relativePath：视作相对 Skill 目录的路径，读取该文件并转 Markdown 返回。
 */
export async function loadSkillById(
    id: string,
    relativePath?: string,
): Promise<LoadSkillResult> {
    const trimmedId = id.trim();
    if (!trimmedId) {
        return {
            found: false,
            error: "id 不能为空。",
            hint: "请使用 search_skills 返回的 id。",
        };
    }

    if (trimmedId.startsWith(WEB_SKILL_ID_PREFIX)) {
        const handle = parseWebSkillId(trimmedId);
        if (!handle) {
            return {
                found: false,
                error: "网络技能 id 格式非法。",
                hint: `网络技能 id 必须形如 ${WEB_SKILL_ID_PREFIX}<handle>，请直接使用 search_skills 返回的 id。`,
            };
        }

        // 权限请求已下沉到 loadWebSkillById：在确认凭据存在、auth 有效、
        // 且能拿到可读名称/简介之后再请求授权，避免"先打扰用户再失败"。
        return loadWebSkillById(handle, relativePath);
    }

    return loadLocalSkillById(trimmedId, relativePath);
}