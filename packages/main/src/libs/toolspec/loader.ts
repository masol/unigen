// packages/main/src/libs/toolspec/loader.ts
//
// Tool Spec 加载器。三层来源（低 → 高优先级）：
//
//   1. `builtin`     ：`toolspec/builtin/*.json`（随应用发布）
//   2. `programmatic`：`toolspec/programmatic/*.ts`（代码预置，JSON 不足以
//                       完全描述，例如 nodejs 的符号链接修复、ffmpeg 的
//                       多 executable）
//   3. `external`    ：`<userData>/runtime/code/toolspecs/*.json`（用户级）
//
// 同 id 时**高优先级覆盖低优先级**；不同 id 全部保留。
//
// 【为什么程序预置也要走 spec 描述而不是 class】
//   - spec 是**数据**：可以被 list / 检查 / 未来被 UI 展示（"内置工具"）；
//   - class 需要独立于 spec 的探测/安装逻辑，本质上是在 spec 里再写一份
//     元数据 —— 两份数据必然漂移；
//   - 少量必须写代码的场景（符号链接、镜像写入）已经通过 `postExtract`
//     枚举显式化；不需要用"整个引擎写代码"来表达。
//
// 【为什么不缓存】
//   加载成本低（readdir + readFile），且外部 spec 可热更新；每次
//   `loadAllSpecs()` 都读盘。调用频率（启动 + API 拉取）可接受。
//
// 【错误处理】
//   单文件失败只 warn + 跳过，不阻断启动；但**「一个都加载不出来」**时
//   `loadAllSpecs()` 会抛错（避免静默把应用变成无工具可用）。

import { codeRuntimeUsertoolspecDir } from "$libs/utils/sys/dir.js";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProgrammaticSpecs } from "./programmatic/index.js";
import type { LoadedToolSpec, ToolSpec } from "./types.js";

const BUILTIN_DIR = fileURLToPath(new URL("./builtin", import.meta.url));

// ── 结构校验 ────────────────────────────────────────────────────

/**
 * 校验 ToolSpec 结构；**只**检查结构完整性，不检查语义（依赖平台/策略）。
 *
 * 语义校验（例如 download 必须有 baseUrls）由 engine-factory 做，这样
 * 加载与"是否可用"解耦：一个不完整的 spec 可以加载并展示在 UI 里，
 * 但尝试安装时才报错 —— 这更利于用户排查"为什么装不上"。
 */
function assertToolSpec(raw: unknown, origin: string): asserts raw is ToolSpec {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`${origin}: 顶层必须是 object`);
    }
    const spec = raw as Record<string, unknown>;
    const required = [
        "id", "name", "kind", "tagline", "testSnippet",
        "install", "verify", "tools",
    ] as const;
    for (const key of required) {
        if (!(key in spec)) throw new Error(`${origin}: 缺少必填字段 "${key}"`);
    }
    if (typeof spec.id !== "string" || !spec.id.trim()) {
        throw new Error(`${origin}: "id" 必须是非空字符串`);
    }
    if (typeof spec.name !== "string" || !spec.name.trim()) {
        throw new Error(`${origin}: "name" 必须是非空字符串`);
    }
    if (!["language", "utility", "sandbox"].includes(spec.kind as string)) {
        throw new Error(`${origin}: "kind" 必须是 language | utility | sandbox`);
    }
    if (typeof spec.testSnippet !== "string") {
        throw new Error(`${origin}: "testSnippet" 必须是字符串（可为空串）`);
    }

    const install = spec.install;
    if (!install || typeof install !== "object") {
        throw new Error(`${origin}: "install" 必须是 object`);
    }
    const inst = install as Record<string, unknown>;
    if (!["download", "system", "manual"].includes(inst.strategy as string)) {
        throw new Error(
            `${origin}: "install.strategy" 必须是 download | system | manual`,
        );
    }
    if (typeof inst.primaryExecutable !== "string" || !inst.primaryExecutable.trim()) {
        throw new Error(`${origin}: "install.primaryExecutable" 必须是非空字符串`);
    }
    if (!Array.isArray(inst.executables) || inst.executables.length === 0) {
        // 兼容：executableRelativePath 单值也可（会被 loader 自动合成）。
        if (!inst.executableRelativePath) {
            throw new Error(
                `${origin}: "install.executables" 必须是非空数组 ` +
                `（或提供 install.executableRelativePath 作为兼容字段）`,
            );
        }
    } else {
        const names = new Set<string>();
        for (const [index, exe] of (inst.executables as unknown[]).entries()) {
            if (!exe || typeof exe !== "object") {
                throw new Error(`${origin}: "install.executables[${index}]" 必须是 object`);
            }
            const e = exe as Record<string, unknown>;
            if (typeof e.name !== "string" || !e.name.trim()) {
                throw new Error(
                    `${origin}: "install.executables[${index}].name" 必须是非空字符串`,
                );
            }
            if (names.has(e.name)) {
                throw new Error(
                    `${origin}: "install.executables" 中出现重复 name "${e.name}"`,
                );
            }
            names.add(e.name);
            if (!e.relativePath || typeof e.relativePath !== "object") {
                throw new Error(
                    `${origin}: "install.executables[${index}].relativePath" 必须是 PlatformMap`,
                );
            }
        }
        if (!names.has(inst.primaryExecutable)) {
            throw new Error(
                `${origin}: "install.primaryExecutable" ("${inst.primaryExecutable}") ` +
                `未在 "install.executables" 中声明`,
            );
        }
    }

    if (inst.strategy === "manual") {
        const manual = inst.manualDownloadUrls;
        const record =
            manual && typeof manual === "object" && !Array.isArray(manual)
                ? (manual as Record<string, unknown>)
                : undefined;
        const hasNonEmptyUrl = (value: unknown): boolean =>
            Array.isArray(value) &&
            value.some(
                (item) =>
                    typeof item === "string" && item.trim().length > 0,
            );
        const hasUrl =
            hasNonEmptyUrl(record?.official) ||
            hasNonEmptyUrl(record?.china);
        if (!hasUrl) {
            throw new Error(
                `${origin}: "install.manualDownloadUrls" 必须至少提供一个非空下载页 URL`,
            );
        }
    }

    const verify = spec.verify;
    if (!verify || typeof verify !== "object") {
        throw new Error(`${origin}: "verify" 必须是 object`);
    }
    if (!Array.isArray((verify as Record<string, unknown>).argv)) {
        throw new Error(`${origin}: "verify.argv" 必须是数组`);
    }

    if (!Array.isArray(spec.tools) || spec.tools.length === 0) {
        throw new Error(`${origin}: "tools" 必须是非空数组`);
    }
    for (const [index, tool] of (spec.tools as unknown[]).entries()) {
        if (!tool || typeof tool !== "object") {
            throw new Error(`${origin}: tools[${index}] 必须是 object`);
        }
        const t = tool as Record<string, unknown>;
        for (const key of ["name", "description", "inputSchema", "exec"] as const) {
            if (!(key in t)) {
                throw new Error(`${origin}: tools[${index}] 缺少 "${key}"`);
            }
        }
        if (!t.exec || typeof t.exec !== "object") {
            throw new Error(`${origin}: tools[${index}].exec 必须是 object`);
        }
        const exec = t.exec as Record<string, unknown>;
        if (
            !["direct", "inline-flag", "stdin-temp", "script-file"].includes(
                exec.mode as string,
            )
        ) {
            throw new Error(
                `${origin}: tools[${index}].exec.mode 必须是 direct | inline-flag | stdin-temp | script-file`,
            );
        }
        if (!Array.isArray(exec.argvTemplate)) {
            throw new Error(`${origin}: tools[${index}].exec.argvTemplate 必须是数组`);
        }
    }
}

/**
 * 归一化 spec：处理旧字段兼容（executableRelativePath → executables）。
 *
 * **原地修改返回新对象**（不改变入参），便于 programmatic / external 一致
 * 处理。
 */
function normalizeSpec(spec: ToolSpec): ToolSpec {
    const install = { ...spec.install };
    if (
        (!install.executables || install.executables.length === 0) &&
        install.executableRelativePath
    ) {
        install.executables = [
            {
                name: install.primaryExecutable,
                relativePath: install.executableRelativePath,
                locate: install.locate,
            },
        ];
    }
    return { ...spec, install };
}

// ── 磁盘读取 ────────────────────────────────────────────────────

async function listJsonFiles(dir: string): Promise<string[]> {
    try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        return entries
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".json"))
            .map((e) => join(dir, e.name))
            .sort();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
    }
}

async function readSpecFile(
    path: string,
    source: "builtin" | "external",
): Promise<LoadedToolSpec> {
    const raw = await fs.readFile(path, "utf8");
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw new Error(
            `${path}: JSON 解析失败：${error instanceof Error ? error.message : String(error)
            }`,
            {
                cause: error
            }
        );
    }
    assertToolSpec(parsed, path);
    const spec = normalizeSpec(parsed);
    return {
        spec,
        source,
        sourcePath: source === "external" ? path : undefined,
    };
}

async function loadFromDir(
    dir: string,
    source: "builtin" | "external",
): Promise<LoadedToolSpec[]> {
    const files = await listJsonFiles(dir);
    const out: LoadedToolSpec[] = [];
    for (const file of files) {
        try {
            out.push(await readSpecFile(file, source));
        } catch (error) {
            Logger.warn(
                `[toolspec] 跳过无效 spec ${file}：${error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }
    return out;
}

// ── 加载入口 ─────────────────────────────────────────────────────

/**
 * 加载全部 spec（三层来源合并）。
 *
 * 优先级处理：先铺 builtin，再铺 programmatic，最后铺 external；同 id
 * 后者覆盖前者，但 `source` 记录的是**最终来源**（用于 UI 展示"是否可
 * 删除"）。
 */
export async function loadAllSpecs(): Promise<LoadedToolSpec[]> {
    const builtin = await loadFromDir(BUILTIN_DIR, "builtin");

    const programmatic: LoadedToolSpec[] = [];
    try {
        const specs = await loadProgrammaticSpecs();
        for (const spec of specs) {
            assertToolSpec(spec, `programmatic:${spec.id}`);
            programmatic.push({
                spec: normalizeSpec(spec),
                source: "programmatic",
            });
        }
    } catch (error) {
        Logger.error(
            `[toolspec] 加载 programmatic spec 失败：${error instanceof Error ? error.message : String(error)
            }`,
        );
    }

    const external = await loadFromDir(
        codeRuntimeUsertoolspecDir(),
        "external",
    );

    const byId = new Map<string, LoadedToolSpec>();
    for (const item of builtin) byId.set(item.spec.id, item);
    for (const item of programmatic) byId.set(item.spec.id, item);
    for (const item of external) byId.set(item.spec.id, item);

    if (byId.size === 0) {
        throw new Error(
            "[toolspec] 未能加载任何工具规范；请检查 builtin / programmatic / external 目录。",
        );
    }

    return [...byId.values()];
}

/**
 * 按 id 加载单个 spec。查表顺序与 `loadAllSpecs()` 相同：external →
 * programmatic → builtin。
 */
export async function loadSpecById(id: string): Promise<LoadedToolSpec | null> {
    const externalDir = codeRuntimeUsertoolspecDir();
    for (const file of await listJsonFiles(externalDir)) {
        try {
            const item = await readSpecFile(file, "external");
            if (item.spec.id === id) return item;
        } catch {
            // 已有 warn；忽略。
        }
    }

    try {
        const programmatic = await loadProgrammaticSpecs();
        for (const spec of programmatic) {
            if (spec.id !== id) continue;
            assertToolSpec(spec, `programmatic:${id}`);
            return { spec: normalizeSpec(spec), source: "programmatic" };
        }
    } catch {
        // 加载失败时继续查 builtin。
    }

    for (const file of await listJsonFiles(BUILTIN_DIR)) {
        try {
            const item = await readSpecFile(file, "builtin");
            if (item.spec.id === id) return item;
        } catch {
            // 已有 warn；忽略。
        }
    }

    return null;
}

/**
 * 写入外部 spec。
 *
 * - 入参是已 parse 的对象；
 * - 原子写（tmp + rename），避免半写文件被读取；
 * - 校验通过才写（防止用户手抖写入坏 JSON 覆盖好 JSON）。
 */
export async function writeExternalSpec(spec: ToolSpec): Promise<string> {
    assertToolSpec(spec, `external:${spec.id}`);

    const dir = codeRuntimeUsertoolspecDir();
    await fs.mkdir(dir, { recursive: true });
    const target = join(dir, `${spec.id}.json`);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(spec, null, 2) + "\n", "utf8");
    await fs.rename(tmp, target);
    return target;
}

/** 删除外部 spec；返回是否真的删除了。 */
export async function deleteExternalSpec(id: string): Promise<boolean> {
    const target = join(codeRuntimeUsertoolspecDir(), `${id}.json`);
    try {
        await fs.unlink(target);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
    }
}