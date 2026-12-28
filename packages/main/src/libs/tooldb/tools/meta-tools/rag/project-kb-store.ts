// packages/main/src/libs/tooldb/tools/meta-tools/rag/project-kb-store.ts
import { KcDirName, MetaDirname } from "$libs/const.js";
import { getRunnerContext } from "$libs/project/controllers/tls.js";
import { throwPrecondition } from "$libs/utils/err.js";
import Logger from "electron-log/main.js";
import { ensureDir, pathExists } from "fs-extra";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getProjectLance } from "./shared.js";

const RESERVED_META_KEYS = new Set(["name", "desc", "files", "disabled"]);

export interface ProjectKbSnapshot {
    id: string;
    name: string;
    description: string;
    files: string[];
    meta: Record<string, unknown>;
    disabled?: boolean;
}

export interface CreateProjectKnowledgeBaseInput {
    id?: string;
    name: string;
    description: string;
    meta?: Record<string, unknown>;
    file?: string;
    content?: string;
}

export interface UpdateProjectKnowledgeBaseInput {
    id: string;
    name?: string;
    description?: string;
    meta?: Record<string, unknown>;
    replaceMeta?: boolean;
}

export interface WriteProjectKnowledgeFileInput {
    id: string;
    file: string;
    content: string;
    mode?: "replace" | "append";
}

type ProjectKbMetaDocument = Record<string, unknown> & {
    name: string;
    desc: string;
    files: string[];
    disabled?: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function requireText(raw: unknown, field: string): string {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) {
        throwPrecondition(`[ProjectKB] ${field} 不能为空。`);
    }
    return value;
}

function normalizeKbId(raw: string): string {
    const id = raw.trim();
    if (!id) {
        throwPrecondition("[ProjectKB] 知识库 id 不能为空。");
    }
    if (
        id === "." ||
        id === ".." ||
        id.includes("/") ||
        id.includes("\\") ||
        id.includes("\0")
    ) {
        throwPrecondition(`[ProjectKB] 非法知识库 id: ${raw}`);
    }
    return id;
}

export function getProjectKbRoot(): string {
    const ctx = getRunnerContext();
    return ctx.prj.getPath([MetaDirname, KcDirName]);
}

function resolveKbDir(root: string, id: string): string {
    const dir = resolve(root, id);
    const rel = relative(root, dir);
    if (
        !rel ||
        rel === ".." ||
        rel.startsWith(`..${sep}`) ||
        isAbsolute(rel)
    ) {
        throwPrecondition(`[ProjectKB] 知识库路径越界: ${id}`);
    }
    return dir;
}

function resolveProjectKbDir(rawId: string): {
    id: string;
    root: string;
    dir: string;
} {
    const id = normalizeKbId(rawId);
    const root = resolve(getProjectKbRoot());
    const dir = resolveKbDir(root, id);
    return { id, root, dir };
}

function normalizeRelativeFile(
    kbDir: string,
    rawPath: string,
): { abs: string; rel: string } {
    const trimmed = rawPath.trim();
    if (!trimmed) {
        throwPrecondition("[ProjectKB] file 不能为空。");
    }
    if (isAbsolute(trimmed)) {
        throwPrecondition("[ProjectKB] file 必须是相对知识库目录的路径。");
    }

    const abs = resolve(kbDir, trimmed);
    const rel = relative(kbDir, abs);
    if (
        !rel ||
        rel === ".." ||
        rel.startsWith(`..${sep}`) ||
        isAbsolute(rel)
    ) {
        throwPrecondition(`[ProjectKB] file 路径越界: ${rawPath}`);
    }

    const normalized = rel.split(sep).join("/");
    if (normalized === "meta.json" || normalized.startsWith("meta.json/")) {
        throwPrecondition("[ProjectKB] file 不能指向 meta.json。");
    }

    return { abs, rel: normalized };
}

function extractExtraMeta(
    doc: Record<string, unknown>,
): Record<string, unknown> {
    const extra: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(doc)) {
        if (!RESERVED_META_KEYS.has(key)) {
            extra[key] = value;
        }
    }
    return extra;
}

function normalizeExtraMeta(meta: unknown): Record<string, unknown> {
    if (meta === undefined) return {};
    if (!isRecord(meta)) {
        throwPrecondition("[ProjectKB] meta 必须是 JSON 对象。");
    }

    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(meta)) {
        if (RESERVED_META_KEYS.has(key)) {
            throwPrecondition(
                `[ProjectKB] meta 不能包含保留键: ${key}（name/desc/files/disabled 由字段管理）。`,
            );
        }
        out[key] = value;
    }
    return out;
}

async function readMetaDocument(
    kbDir: string,
): Promise<ProjectKbMetaDocument> {
    const metaPath = join(kbDir, "meta.json");

    let raw: string;
    try {
        raw = await readFile(metaPath, "utf8");
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
            throwPrecondition(`[ProjectKB] 知识库不存在或缺少 meta.json: ${kbDir}`);
        }
        throw error;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throwPrecondition(`[ProjectKB] meta.json 不是合法 JSON: ${metaPath}`);
    }

    if (!isRecord(parsed)) {
        throwPrecondition(`[ProjectKB] meta.json 必须是 JSON 对象: ${metaPath}`);
    }

    const name = requireText(parsed.name, "meta.name");
    const desc = requireText(parsed.desc, "meta.desc");

    const rawFiles = parsed.files;
    if (rawFiles !== undefined && !Array.isArray(rawFiles)) {
        throwPrecondition(`[ProjectKB] meta.files 必须是字符串数组: ${metaPath}`);
    }

    const files: string[] = [];
    for (const item of rawFiles ?? []) {
        if (typeof item !== "string") {
            throwPrecondition(`[ProjectKB] meta.files 必须是字符串数组: ${metaPath}`);
        }
        const file = item.trim();
        if (file) files.push(file);
    }

    const disabled =
        typeof parsed.disabled === "boolean" ? parsed.disabled : undefined;

    const extra = extractExtraMeta(parsed);

    return {
        ...extra,
        name,
        desc,
        files,
        ...(disabled !== undefined ? { disabled } : {}),
    };
}

async function writeMetaDocument(
    kbDir: string,
    doc: ProjectKbMetaDocument,
): Promise<void> {
    await ensureDir(kbDir);

    const metaPath = join(kbDir, "meta.json");
    const tmp = `${metaPath}.${process.pid}.${Date.now()}.${Math.random()
        .toString(36)
        .slice(2)}.tmp`;

    const payload: Record<string, unknown> = {
        name: doc.name,
        desc: doc.desc,
        files: doc.files,
        ...(doc.disabled !== undefined ? { disabled: doc.disabled } : {}),
        ...extractExtraMeta(doc),
    };

    try {
        await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
        await rename(tmp, metaPath);
    } catch (error) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw error;
    }
}

function toSnapshot(
    id: string,
    doc: ProjectKbMetaDocument,
): ProjectKbSnapshot {
    return {
        id,
        name: doc.name,
        description: doc.desc,
        files: [...doc.files],
        meta: extractExtraMeta(doc),
        ...(doc.disabled !== undefined ? { disabled: doc.disabled } : {}),
    };
}

async function syncProjectKb(id: string): Promise<void> {
    const lance = await getProjectLance();
    if (!lance) {
        throwPrecondition("[ProjectKB] 项目级检索库不可用，无法更新索引。");
    }

    const { dir } = resolveProjectKbDir(id);
    await lance.search.kb.syncKnowledgeBaseFromDir(dir);
}

export async function createProjectKnowledgeBase(
    input: CreateProjectKnowledgeBaseInput,
): Promise<ProjectKbSnapshot> {
    const root = resolve(getProjectKbRoot());
    await ensureDir(root);

    const id = input.id?.trim() ? normalizeKbId(input.id) : randomUUID();
    const dir = resolveKbDir(root, id);

    if (await pathExists(dir)) {
        throwPrecondition(`[ProjectKB] 知识库已存在: ${id}`);
    }

    const name = requireText(input.name, "name");
    const description = requireText(input.description, "description");
    const extra = normalizeExtraMeta(input.meta);

    const files: string[] = [];
    let initialFile: { abs: string; rel: string; content: string } | null = null;

    if (input.content !== undefined) {
        const content = String(input.content);
        if (!content.trim()) {
            throwPrecondition("[ProjectKB] content 不能为空。");
        }

        const fileRaw = input.file?.trim() || "content.md";
        const normalized = normalizeRelativeFile(dir, fileRaw);
        initialFile = { ...normalized, content };
        files.push(normalized.rel);
    } else if (input.file?.trim()) {
        throwPrecondition("[ProjectKB] 创建时提供 file 必须同时提供 content。");
    }

    const doc: ProjectKbMetaDocument = {
        ...extra,
        name,
        desc: description,
        files,
    };

    try {
        await ensureDir(dir);
        if (initialFile) {
            await ensureDir(dirname(initialFile.abs));
            await writeFile(initialFile.abs, initialFile.content, "utf8");
        }
        await writeMetaDocument(dir, doc);
    } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
    }

    try {
        await syncProjectKb(id);
    } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        const lance = await getProjectLance().catch(() => null);
        if (lance) {
            await lance.search.kb
                .removeKnowledgeBase(id)
                .catch(() => undefined);
        }
        throw error;
    }

    return toSnapshot(id, doc);
}

export async function getProjectKnowledgeBase(
    id: string,
): Promise<ProjectKbSnapshot> {
    const { id: safeId, dir } = resolveProjectKbDir(id);

    if (!(await pathExists(dir))) {
        throwPrecondition(`[ProjectKB] 知识库不存在: ${safeId}`);
    }

    const doc = await readMetaDocument(dir);
    return toSnapshot(safeId, doc);
}

export async function updateProjectKnowledgeBase(
    input: UpdateProjectKnowledgeBaseInput,
): Promise<ProjectKbSnapshot> {
    if (input.replaceMeta && input.meta === undefined) {
        throwPrecondition("[ProjectKB] replaceMeta=true 时必须提供 meta。");
    }

    const { id: safeId, dir } = resolveProjectKbDir(input.id);
    const current = await readMetaDocument(dir);

    const nextName =
        input.name !== undefined
            ? requireText(input.name, "name")
            : current.name;
    const nextDesc =
        input.description !== undefined
            ? requireText(input.description, "description")
            : current.desc;

    const currentExtra = extractExtraMeta(current);
    const patch = normalizeExtraMeta(input.meta);

    const nextExtra = input.replaceMeta
        ? patch
        : { ...currentExtra, ...patch };

    const nextDoc: ProjectKbMetaDocument = {
        ...nextExtra,
        name: nextName,
        desc: nextDesc,
        files: current.files,
        ...(current.disabled !== undefined
            ? { disabled: current.disabled }
            : {}),
    };

    await writeMetaDocument(dir, nextDoc);

    const nameDescChanged =
        nextName !== current.name || nextDesc !== current.desc;

    if (nameDescChanged && !nextDoc.disabled) {
        await syncProjectKb(safeId);
    }

    return toSnapshot(safeId, nextDoc);
}

export async function writeProjectKnowledgeFile(
    input: WriteProjectKnowledgeFileInput,
): Promise<ProjectKbSnapshot> {
    const content = typeof input.content === "string" ? input.content : "";
    if (!content.trim()) {
        throwPrecondition("[ProjectKB] content 不能为空。");
    }

    const { id: safeId, dir } = resolveProjectKbDir(input.id);
    const doc = await readMetaDocument(dir);
    const { abs, rel } = normalizeRelativeFile(dir, input.file);

    const mode = input.mode ?? "replace";
    let nextContent = content;

    if (mode === "append") {
        let previous = "";
        try {
            previous = await readFile(abs, "utf8");
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ENOENT") throw error;
        }
        nextContent = previous + content;
    }

    await ensureDir(dirname(abs));
    await writeFile(abs, nextContent, "utf8");

    const files = doc.files.includes(rel)
        ? doc.files
        : [...doc.files, rel];

    const nextDoc: ProjectKbMetaDocument = {
        ...doc,
        files,
    };

    await writeMetaDocument(dir, nextDoc);
    await syncProjectKb(safeId);

    return toSnapshot(safeId, nextDoc);
}

export async function removeProjectKnowledgeFile(input: {
    id: string;
    file: string;
}): Promise<ProjectKbSnapshot> {
    const { id: safeId, dir } = resolveProjectKbDir(input.id);
    const doc = await readMetaDocument(dir);
    const { abs, rel } = normalizeRelativeFile(dir, input.file);

    if (!doc.files.includes(rel)) {
        throwPrecondition(`[ProjectKB] 文件不在知识库中: ${rel}`);
    }

    await rm(abs, { force: true });

    const nextDoc: ProjectKbMetaDocument = {
        ...doc,
        files: doc.files.filter((file) => file !== rel),
    };

    await writeMetaDocument(dir, nextDoc);
    await syncProjectKb(safeId);

    return toSnapshot(safeId, nextDoc);
}

export async function deleteProjectKnowledgeBase(id: string): Promise<void> {
    const { id: safeId, dir } = resolveProjectKbDir(id);

    if (!(await pathExists(dir))) {
        throwPrecondition(`[ProjectKB] 知识库不存在: ${safeId}`);
    }

    const lance = await getProjectLance().catch(() => null);

    await rm(dir, { recursive: true, force: true });

    if (lance) {
        try {
            await lance.search.kb.removeKnowledgeBase(safeId);
        } catch (error) {
            Logger.warn(
                `[ProjectKB] 已删除磁盘知识库 ${safeId}，但索引清理失败；下次启动同步时会清理。`,
                error,
            );
        }
    }
}