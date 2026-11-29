// packages/main/src/libs/blueprint/capability/local/context/file-content.ts
//
// `{{fileContent "path"}}` helper 的路径解析与读取实现。
//
// 路径约定:
//   /xxx 或 C:\xxx : 操作系统绝对路径,直接读取(不受项目/PAC 根限制);
//   $xxx           : 相对项目根,不允许通过 `..` 逃逸项目根;
//   #xxx           : 相对 PAC 根(compiled.rootBase),不允许逃逸 PAC 根;
//   xxx            : 相对当前 agent 源文件所在目录(compiled.base),可上溯但不出项目根。
//
// 输入分隔符统一按 POSIX 处理:先 `\` → `/`,再 split,即使跨平台也能一致。
// 最终交给 `prj.getPath(segments)` 拼为宿主平台可读的绝对路径。

import type { IProjectContext } from "$libs/project/type.js";
import Logger from "electron-log/main.js";
import { readFile } from "node:fs/promises";
import path from "node:path";

function toPosixSegments(p: string): string[] {
    return p
        .replace(/\\/g, "/")
        .split("/")
        .filter((s) => s.length > 0);
}

function resolveRelSegments(
    base: string[],
    rel: string[],
    original: string,
): string[] {
    const out = [...base];
    for (const seg of rel) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            if (out.length === 0) {
                throw new Error(`fileContent 路径越界,不允许逃逸项目根: ${original}`);
            }
            out.pop();
            continue;
        }
        out.push(seg);
    }
    return out;
}

function ensureUnderRoot(
    root: string[],
    full: string[],
    original: string,
): void {
    if (full.length < root.length) {
        throw new Error(`fileContent 路径越界,不允许逃逸 PAC 根目录: ${original}`);
    }
    for (let i = 0; i < root.length; i++) {
        if (full[i] !== root[i]) {
            throw new Error(`fileContent 路径越界,不允许逃逸 PAC 根目录: ${original}`);
        }
    }
}

/**
 * 把模板中声明的路径解析为绝对路径。
 *
 * 供外部调用与编译期/运行期诊断使用;`{{fileContent}}` helper 内部也走此函数,
 * 保证错误信息统一。
 */
export function resolveContentPath(
    rawPath: string,
    compiled: { base: string[]; rootBase: string[]; sourcePath: string },
    prj: IProjectContext,
): string {
    const trimmed = rawPath.trim();
    if (!trimmed) {
        throw new Error("fileContent 路径为空");
    }

    // 操作系统绝对路径
    if (path.isAbsolute(trimmed)) {
        return trimmed;
    }

    const prefix = trimmed[0];
    let base: string[];
    let rel: string[];

    if (prefix === "$") {
        base = [];
        rel = toPosixSegments(trimmed.slice(1));
    } else if (prefix === "#") {
        base = compiled.rootBase;
        rel = toPosixSegments(trimmed.slice(1));
    } else {
        base = compiled.base;
        rel = toPosixSegments(trimmed);
    }

    const resolved = resolveRelSegments(base, rel, trimmed);

    if (prefix === "#") {
        ensureUnderRoot(compiled.rootBase, resolved, trimmed);
    }

    const abs = prj.getPath(resolved);
    if (!abs) {
        throw new Error(`无法解析 fileContent 路径: ${trimmed}`);
    }
    return abs;
}

/**
 * 读取文件为 UTF-8 字符串。异常向上抛出,由 helper 层负责静默为 warning。
 *
 * 该函数供 `{{fileContent}}` helper 与外部调用者使用。模板层通过占位符
 * + 异步替换的机制来消费它（见 `template.ts` 中的 `fileContentHelper`），
 * 因此 helper 本身可以在同步渲染期间返回占位符，真正读取在这里异步完成。
 */
export async function readFileContent(
    rawPath: string,
    compiled: { base: string[]; rootBase: string[]; sourcePath: string },
    prj: IProjectContext,
): Promise<string> {
    const abs = resolveContentPath(rawPath, compiled, prj);
    Logger.debug(`[PAC] fileContent 读取 ${rawPath} => ${abs}`);
    return await readFile(abs, "utf-8");
}