// packages/main/src/libs/tooldb/tools/meta-tools/rag/skill.ts
import { installSkill } from "$libs/loader/skill/install.js";
import { getRunnerContext } from "$libs/project/controllers/runner.js";
import {
    skillFinderManager,
    type DownloadAuthHeaders,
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
 * 调用方拿到的顺序即 fallback 顺序：web1, global1, project1, web2, global2,
 * project2... —— 该顺序同时作为上层 rerank 的输入顺序；rerank 未启用或失败
 * 时按此顺序直接截断，从而在本地配置不完整时仍能优先返回网络候选。
 */
export type SkillSearchCandidate = ScopedSkill | WebScopedSkill;

export interface SearchSkillsAcrossOptions {
    /**
     * 是否同时检索网络技能。
     *
     * - false（默认）：仅返回本地候选 `ScopedSkill[]`，顺序与旧实现一致
     *   （project 全 → global 全），不引入 web，避免旧调用方行为漂移；
     * - true：返回 web + global + project 交错排序的 `SkillSearchCandidate[]`，
     *   供上层统一 rerank。web 检索失败时降级为 global + project 交错。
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

/**
 * 按 web1, global1, project1, web2, global2, project2... 交错拼接候选。
 *
 * 该顺序同时作为：
 *   - 上层 rerank 的输入顺序；
 *   - rerank 未启用 / 失败时的 fallback 顺序。
 *
 * 偏好 web > global > project 的原因：网络技能由服务端保证语义相关度，
 * 不依赖本地配置；全局库次之；项目库作为最后补充，避免本地配置缺失时
 * 整体相关性塌陷。
 */
function interleaveWebGlobalProject(
    web: readonly WebScopedSkill[],
    global: readonly ScopedSkill[],
    project: readonly ScopedSkill[],
): SkillSearchCandidate[] {
    const result: SkillSearchCandidate[] = [];
    const seen = new Set<string>();
    const max = Math.max(web.length, global.length, project.length);

    for (let i = 0; i < max; i += 1) {
        const webCandidate = web[i];
        if (webCandidate && !seen.has(candidateId(webCandidate))) {
            seen.add(candidateId(webCandidate));
            result.push(webCandidate);
        }

        const globalCandidate = global[i];
        if (globalCandidate && !seen.has(candidateId(globalCandidate))) {
            seen.add(candidateId(globalCandidate));
            result.push(globalCandidate);
        }

        const projectCandidate = project[i];
        if (projectCandidate && !seen.has(candidateId(projectCandidate))) {
            seen.add(candidateId(projectCandidate));
            result.push(projectCandidate);
        }
    }

    return result;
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
 * - `webSearch: true`：返回 web + global + project 交错排序的
 *   `SkillSearchCandidate[]`，供上层统一 rerank。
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

    // 未启用 web：返回 ScopedSkill[]，顺序与旧实现完全一致。调用方若需要
    // 交错顺序或统一 rerank，应显式传入 webSearch: true。
    if (!shouldSearchWeb) {
        return [...projectDeduped, ...globalDeduped];
    }

    if (webResult?.error) {
        Logger.warn(
            `[Skill] 网络技能检索失败，将仅使用本地结果：${webResult.error}`,
        );
    }

    const webCandidates = webResult?.error
        ? []
        : toWebCandidates(webResult?.skills ?? []);

    // 返回 web + global + project 交错候选，由调用方统一 rerank。
    // rerank 不存在或失败时，按此顺序直接截断即可获得 web > global > project
    // 的 fallback 行为。
    return interleaveWebGlobalProject(
        webCandidates,
        globalDeduped,
        projectDeduped,
    );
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
    let known: { zipUrl: string; handle: string; savedAt: number } | undefined;
    try {
        known = skillFinderManager
            .listKnownDownloads()
            .find((entry) => entry.handle === handle);
    } catch (error) {
        return {
            found: false,
            error: errorMessage(error),
            hint: "网络技能必须在 runner 会话内加载；请重新调用 search_skills 后再试。",
        };
    }

    if (!known) {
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
        return {
            found: false,
            error: errorMessage(error),
            hint: "网络技能必须在会话内加载；请重新调用 search_skills 后再试。",
        };
    }

    if (!auth) {
        return {
            found: false,
            error: `网络技能下载凭据已失效: ${handle}`,
            hint: "请重新调用 search_skills 获取新的 webskill: id。",
        };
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
            return {
                found: false,
                error: "网络技能已安装，但未能解析出技能 id。",
                hint: "请检查该技能归档内的 SKILL.md 是否合法。",
            };
        }

        return await loadLocalSkillById(installed.id, relativePath);
    } catch (error) {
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


        const allowed = await requirePermission(
            'config',
            `从网络下载安装技能（${handle})`,
        );
        if (!allowed) {
            throw new Error(
                `用户拒绝授予「配置权限」，已取消技能${id}的安装请求。`,
            );
        }

        return loadWebSkillById(handle, relativePath);
    }

    return loadLocalSkillById(trimmedId, relativePath);
}