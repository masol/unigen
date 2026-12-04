import type { IProjectContext } from "$libs/project/type.js";
import { throwPrecondition } from "$libs/utils/err.js";
import matter from "@11ty/gray-matter";
import Logger from "electron-log/main.js";
import fs from "node:fs/promises";
import { INPUT_VAR } from "../context/index.js";
import type { JsonValue, PacFrontMatter, UserTemplateSource } from "../type.js";
import { resolveProjectPath } from "./paths.js";

const USER_TEMPLATE_FM_ALLOWED = new Set(["setDefault"]);
const FALLBACK_TEMPLATE = `{{${INPUT_VAR}}}`;

export interface ResolvedUserTemplate {
    template: string;
    extraDefaults: Record<string, JsonValue>;
    /**
     * 模板来源:
     *   - "inline":  作者在 front matter 中声明了 userTemplate;
     *   - "file":    通过 userTemplatePath 成功加载;
     *   - "default": 未声明,或 userTemplatePath 读取 / 正文为空而降级为兜底。
     *                此时 template 恒为 `{{input}}`,运行期需要绕过模板子系统。
     */
    source: UserTemplateSource;
}

export async function resolveUserTemplate(
    fm: PacFrontMatter,
    rootBase: string[],
    prj: IProjectContext,
    currentBase: string[],
    sourcePath: string,
    pacRoot?: string,
): Promise<ResolvedUserTemplate> {
    const inline = fm.userTemplate;
    const path = fm.userTemplatePath;

    const hasInline = typeof inline === "string" && inline.trim().length > 0;
    const hasPath = typeof path === "string" && path.trim().length > 0;

    if (hasInline && hasPath) {
        throwPrecondition(
            `[PAC] userTemplate 与 userTemplatePath 不可同时声明 (${sourcePath})`,
        );
    }

    if (hasInline) {
        return {
            template: inline as string,
            extraDefaults: {},
            source: "inline",
        };
    }

    if (hasPath) {
        const resolved = resolveProjectPath(
            prj,
            rootBase,
            currentBase,
            path as string,
            ".md",
            pacRoot,
        );
        let raw: string;
        try {
            raw = await fs.readFile(resolved.abs, "utf-8");
        } catch (e) {
            Logger.warn(
                `[PAC] 读取 userTemplatePath 失败，回退 ${FALLBACK_TEMPLATE}: ${path} ` +
                `(${e instanceof Error ? e.message : String(e)}) (${sourcePath})`,
            );
            return {
                template: FALLBACK_TEMPLATE,
                extraDefaults: {},
                source: "default",
            };
        }

        let utFm: Record<string, unknown> = {};
        let content = raw;

        try {
            const parsed = matter(raw) as { data: Record<string, unknown>; content: string };
            utFm = structuredClone(parsed.data ?? {});
            content = parsed.content ?? "";
        } catch (e) {
            Logger.warn(
                `[PAC] 用户模板 front matter 解析失败，已忽略: ${path} ` +
                `(${e instanceof Error ? e.message : String(e)})`,
            );
        }

        const extraDefaults: Record<string, JsonValue> = {};
        const relAbs = resolved.segments.slice(rootBase.length).join("/");

        for (const [k, v] of Object.entries(utFm)) {
            if (!USER_TEMPLATE_FM_ALLOWED.has(k)) {
                Logger.warn(
                    `[PAC] 用户模板 ${relAbs} 的 front matter.${k} 已忽略` +
                    `(用户模板文件仅支持 setDefault) [由 ${sourcePath} 引用]`,
                );
                continue;
            }
            if (k === "setDefault") {
                if (v && typeof v === "object" && !Array.isArray(v)) {
                    Object.assign(extraDefaults, v as Record<string, JsonValue>);
                } else {
                    Logger.warn(`[PAC] 用户模板 ${relAbs} 的 setDefault 不是对象,已忽略`);
                }
            }
        }

        const tpl = content.trim();
        if (tpl.length === 0) {
            Logger.warn(
                `[PAC] userTemplatePath 文件正文为空，回退 ${FALLBACK_TEMPLATE}: ${path} ` +
                `(${sourcePath})`,
            );
            return {
                template: FALLBACK_TEMPLATE,
                extraDefaults,
                source: "default",
            };
        }
        return { template: tpl, extraDefaults, source: "file" };
    }

    return {
        template: FALLBACK_TEMPLATE,
        extraDefaults: {},
        source: "default",
    };
}