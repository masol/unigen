// packages/main/src/libs/tooldb/tools/meta-tools/rag/tools.ts
import { stableConfig } from "$libs/store/stable.js";
import { ToolDefinition } from "$libs/tooldb/type.js";
import { ensureSearch } from "$libs/utils/requirement/helper.js";
import Logger from "electron-log/main.js";
import { z } from "zod";
import { buildAiTool } from "../../../builder.js";
import { errorMessage } from "../error.js";
import {
    loadSkillToolName,
    queryAllKnowledgeToolName,
    queryKnowledgeToolName,
    searchKnowledgeBasesToolName,
    searchSkillsToolName,
} from "../names.js";
import {
    listAllKnowledgeBases,
    queryAllKnowledge,
    queryKnowledgeById,
    searchKnowledgeCatalogAcross,
} from "./knowledge.js";
import {
    createProjectKnowledgeBase,
    deleteProjectKnowledgeBase,
    getProjectKnowledgeBase,
    removeProjectKnowledgeFile,
    updateProjectKnowledgeBase,
    writeProjectKnowledgeFile,
    type ProjectKbSnapshot,
} from "./project-kb-store.js";
import { DEFAULT_LIMIT, rerankCandidates } from "./shared.js";
import {
    candidateSearchText,
    isWebSkillCandidate,
    loadSkillById,
    searchSkillsAcross,
    type SkillSearchCandidate,
} from "./skill.js";

export const manageProjectKnowledgeBaseToolName =
    "manage_project_knowledge";

const NO_SKILL_HINT =
    "No matching skill. Rephrase the capability description; do not retry synonyms.";

const NO_KB_HINT =
    "No matching knowledge base. Rephrase the topic, use scope to widen search, or leave query empty to list available bases.";

const NO_KB_CHUNK_HINT =
    "No chunks found. The knowledge base may be empty or the query does not match its content.";

const skillRefSchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    path: z.string().optional(),
});

const skillSearchOutputSchema = z.object({
    skills: z.array(skillRefSchema),
    hint: z.string().optional(),
});

const loadSkillOutputSchema = z.object({
    found: z.boolean(),
    id: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    path: z.string().optional(),
    text: z.string().optional(),
    metadata: z.unknown().optional(),
    error: z.string().optional(),
    hint: z.string().optional(),
});

const scopeSchema = z.enum(["project", "global"]);

const kbRefSchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    scope: scopeSchema,
});

const kbSearchOutputSchema = z.object({
    knowledgeBases: z.array(kbRefSchema),
    hint: z.string().optional(),
});

const chunkOutputSchema = z.object({
    kbId: z.string(),
    kbName: z.string().optional(),
    chunkId: z.string(),
    text: z.string(),
    title: z.string(),
    source: z.string(),
    metadata: z.unknown().optional(),
    scope: scopeSchema.optional(),
});

const queryKnowledgeOutputSchema = z.object({
    kbId: z.string().optional(),
    scope: scopeSchema.optional(),
    chunks: z.array(chunkOutputSchema),
    error: z.string().optional(),
    hint: z.string().optional(),
});

const queryAllKnowledgeOutputSchema = z.object({
    chunks: z.array(chunkOutputSchema),
    error: z.string().optional(),
    hint: z.string().optional(),
});

const manageProjectKnowledgeBaseOutputSchema = z.object({
    ok: z.boolean(),
    id: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    files: z.array(z.string()).optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
    disabled: z.boolean().optional(),
    deleted: z.boolean().optional(),
    error: z.string().optional(),
    hint: z.string().optional(),
});

function scopeField() {
    return z
        .enum(["all", "global", "project"])
        .optional()
        .describe(
            "Scope: all (default), project (editable), or global (read-only).",
        );
}

function buildSearchSkillsInputSchema() {
    const isChina = stableConfig().get("isChina");

    return z.object({
        query: z
            .string()
            .min(1)
            .describe(
                `Capability or task scenario keywords (e.g. "extract PDF tables", "code review workflow"). Do not pass a skill name.` +
                (isChina ? " Prefer Chinese keywords." : ""),
            ),
        limit: z
            .number()
            .int()
            .min(1)
            .max(20)
            .optional()
            .describe("Maximum number of skills to return. Default 8."),
        searchInternet: z
            .boolean()
            .optional()
            .describe(
                `Also search the public internet skill catalog. Default false. Internet ids may start with "webskill:" and load with the same load_skill. When true, internet results set relevance order; same-name local skills replace them in place.`,
            ),
    });
}

const loadSkillInputSchema = z.object({
    id: z
        .string()
        .min(1)
        .describe(
            "Skill id returned by search_skills (local id or webskill:... internet id). Do not construct it yourself.",
        ),
    path: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
            "Only when the skill body/description asks for an extension file. Relative path inside the skill directory; must not be absolute or escape the directory. Returns that file's content instead of the skill body. Omit on first call.",
        ),
});

const searchKnowledgeBasesInputSchema = z.object({
    query: z
        .string()
        .trim()
        .describe(
            "Topic covered by the knowledge base, not a specific question. " +
            "Leave empty (\"\") to list every available base in the given scope " +
            "(returns id/name/description/scope); combine with scope='project' to " +
            "list project KBs. Use query_knowledge or query_all_knowledge for " +
            "questions inside a base.",
        ),
    limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Maximum number of knowledge bases to return. Default 8."),
    scope: scopeField(),
});

const queryKnowledgeInputSchema = z.object({
    id: z
        .string()
        .min(1)
        .describe(
            "Knowledge-base id returned by search_knowledge_bases. Do not construct it yourself.",
        ),
    query: z
        .string()
        .min(1)
        .describe(
            `Natural-language question inside this knowledge base, e.g. "what is the API versioning policy".`,
        ),
    limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Maximum number of chunks to return. Default 8."),
    scope: scopeField(),
});

const queryAllKnowledgeInputSchema = z.object({
    query: z
        .string()
        .min(1)
        .describe(
            `Information gap or preference question, e.g. "project convention for error log format", "preferred commit message style". Do not pass tool usage, schemas, or general concept questions.`,
        ),
    limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Maximum number of chunks to return. Default 8."),
    scope: scopeField(),
});

const manageProjectKnowledgeBaseInputSchema = z.object({
    action: z
        .enum(["get", "create", "update", "delete", "write_file", "remove_file"])
        .describe(
            "Project-level KB operation. Global KBs are read-only. This tool " +
            "operates on one KB per call — to list ids, call search_knowledge_bases " +
            "with scope='project' and an empty query.",
        ),
    id: z
        .string()
        .optional()
        .describe(
            "Project KB id returned by search_knowledge_bases (scope='project'). " +
            "Required for every action except create.",
        ),
    name: z
        .string()
        .optional()
        .describe("KB name. Required for create; optional for update."),
    description: z
        .string()
        .optional()
        .describe("KB description. Required for create; optional for update."),
    meta: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
            "Arbitrary JSON object stored in project KB meta.json — use it as a " +
            "document-store table (nested objects/arrays allowed). Reserved keys " +
            "name/desc/files/disabled are managed by fields. Meta is not indexed " +
            "for retrieval; use file content for semantic search.",
        ),
    replaceMeta: z
        .boolean()
        .optional()
        .describe(
            "For update: replace all arbitrary meta keys instead of shallow merge. Default false.",
        ),
    file: z
        .string()
        .optional()
        .describe(
            "Relative file path in this KB (e.g. book.md). Required for write_file/remove_file; optional for create with content (default content.md).",
        ),
    content: z
        .string()
        .optional()
        .describe(
            "Text content of the file. Required for write_file; optional for " +
            "create (written to `file` or content.md). write_file replaces unless " +
            "mode=append. Use this to store an entire book or document verbatim.",
        ),
    mode: z
        .enum(["replace", "append"])
        .optional()
        .describe("write_file mode. Default replace."),
});

type SearchSkillsInput = z.infer<ReturnType<typeof buildSearchSkillsInputSchema>>;
type SearchSkillsOutput = z.infer<typeof skillSearchOutputSchema>;
type SkillRefOutput = z.infer<typeof skillRefSchema>;
type LoadSkillInput = z.infer<typeof loadSkillInputSchema>;
type LoadSkillOutput = z.infer<typeof loadSkillOutputSchema>;
type SearchKnowledgeBasesInput = z.infer<
    typeof searchKnowledgeBasesInputSchema
>;
type SearchKnowledgeBasesOutput = z.infer<typeof kbSearchOutputSchema>;
type QueryKnowledgeInput = z.infer<typeof queryKnowledgeInputSchema>;
type QueryKnowledgeOutput = z.infer<typeof queryKnowledgeOutputSchema>;
type QueryAllKnowledgeInput = z.infer<typeof queryAllKnowledgeInputSchema>;
type QueryAllKnowledgeOutput = z.infer<typeof queryAllKnowledgeOutputSchema>;
type ManageProjectKnowledgeBaseInput = z.infer<
    typeof manageProjectKnowledgeBaseInputSchema
>;
type ManageProjectKnowledgeBaseOutput = z.infer<
    typeof manageProjectKnowledgeBaseOutputSchema
>;

function toSkillRefOutput(candidate: SkillSearchCandidate): SkillRefOutput {
    if (isWebSkillCandidate(candidate)) {
        return {
            id: candidate.skill.id,
            name: candidate.skill.name,
            description: candidate.skill.description,
        };
    }

    const skillPath = String(candidate.row.path ?? "");
    return {
        id: String(candidate.row.id),
        name: String(candidate.row.name),
        description: String(candidate.row.description),
        ...(skillPath ? { path: skillPath } : {}),
    };
}

function toManageOutput(
    snapshot: ProjectKbSnapshot,
): ManageProjectKnowledgeBaseOutput {
    return {
        ok: true,
        id: snapshot.id,
        name: snapshot.name,
        description: snapshot.description,
        files: snapshot.files,
        meta: snapshot.meta,
        ...(snapshot.disabled !== undefined
            ? { disabled: snapshot.disabled }
            : {}),
    };
}

function requireKbId(id: string | undefined): string {
    const trimmed = id?.trim() ?? "";
    if (!trimmed) {
        throw new Error("id is required for this action.");
    }
    return trimmed;
}

export const searchSkillsToolDef: ToolDefinition<
    SearchSkillsInput,
    SearchSkillsOutput
> = {
    name: searchSkillsToolName,
    description:
        "Search reusable skills for a capability, procedure, method, or workflow. Do not use for tools (search_tools) or facts/preferences (query_all_knowledge). Use capability keywords, not guessed skill names. Returns id/name/description; on hit call load_skill with id. Set searchInternet:true to also search the public catalog; internet ids may use webskill: and load with the same load_skill.",
    get inputSchema() {
        return buildSearchSkillsInputSchema();
    },
    outputSchema: skillSearchOutputSchema,
    execute: async ({ query, limit, searchInternet }) => {
        const finalLimit = limit ?? DEFAULT_LIMIT;
        const searchInternetEnabled = searchInternet === true;
        const hints: string[] = [];

        await ensureSearch();

        let candidates: SkillSearchCandidate[] = [];
        try {
            candidates = (await searchSkillsAcross(query, finalLimit, {
                webSearch: searchInternetEnabled,
            })) as SkillSearchCandidate[];
        } catch (error) {
            const message = errorMessage(error);
            Logger.warn(
                "[ToolDB] search_skills 检索失败，返回空结果。",
                error,
            );
            hints.push(`Skill search failed: ${message}.`);
        }

        const reranked = await rerankCandidates(
            query,
            candidates,
            candidateSearchText,
            finalLimit,
        );

        const skills: SkillRefOutput[] = reranked.map(toSkillRefOutput);

        if (skills.length === 0) {
            hints.push(NO_SKILL_HINT);
            if (!searchInternetEnabled) {
                hints.push(
                    "If the capability may be in the public internet catalog, retry with searchInternet:true.",
                );
            }
        }

        return {
            skills,
            hint: hints.length > 0 ? hints.join(" ") : undefined,
        };
    },
};

export const loadSkillToolDef: ToolDefinition<
    LoadSkillInput,
    LoadSkillOutput
> = {
    name: loadSkillToolName,
    description:
        "Load a skill body, or an extension file inside its directory. Use only with an id from search_skills; do not guess content or ids. Web skill ids install automatically on first load and use the same interface. No path: returns the skill body in text. With path: returns that relative file's Markdown instead of the body.",
    inputSchema: loadSkillInputSchema,
    outputSchema: loadSkillOutputSchema,
    execute: async ({ id, path: relativePath }) => {
        try {
            return await loadSkillById(id, relativePath);
        } catch (error) {
            return {
                found: false,
                error: errorMessage(error),
                hint: "Confirm the id comes from search_skills and path is a relative path inside the skill directory.",
            };
        }
    },
};

export const searchKnowledgeBasesToolDef: ToolDefinition<
    SearchKnowledgeBasesInput,
    SearchKnowledgeBasesOutput
> = {
    name: searchKnowledgeBasesToolName,
    description:
        "Search the knowledge-base catalog (not chunks): returns id, name, description, and scope. KBs store private preferences, project constraints, historical decisions, and facts—not general reference or tool manuals. Use when the base covering a topic is unknown, to confirm coverage, or with an empty query to list every available base in the given scope. scope: all (default), project (editable), global (read-only). Then call query_knowledge for one base or query_all_knowledge across bases. To create/update/delete KBs or write files/meta, use manage_project_knowledge.",
    inputSchema: searchKnowledgeBasesInputSchema,
    outputSchema: kbSearchOutputSchema,
    execute: async ({ query, limit, scope }) => {
        try {
            await ensureSearch();

            const finalLimit = limit ?? DEFAULT_LIMIT;
            const selectedScope = scope ?? "all";
            const q = query.trim();

            if (!q) {
                const all = await listAllKnowledgeBases(
                    finalLimit,
                    selectedScope,
                );
                const knowledgeBases = all.map((item) => ({
                    id: String(item.row.id),
                    name: String(item.row.name),
                    description: String(item.row.description),
                    scope: item.scope,
                }));
                return {
                    knowledgeBases,
                    hint:
                        knowledgeBases.length > 0
                            ? undefined
                            : NO_KB_HINT,
                };
            }

            const candidates = await searchKnowledgeCatalogAcross(
                q,
                finalLimit,
                selectedScope,
            );

            const reranked = await rerankCandidates(
                q,
                candidates,
                (item) => `${item.row.name}\n${item.row.description}`,
                finalLimit,
            );

            const knowledgeBases = reranked.map((item) => ({
                id: String(item.row.id),
                name: String(item.row.name),
                description: String(item.row.description),
                scope: item.scope,
            }));

            return {
                knowledgeBases,
                hint:
                    knowledgeBases.length > 0
                        ? undefined
                        : NO_KB_HINT,
            };
        } catch (error) {
            const message = errorMessage(error);
            Logger.warn(
                "[ToolDB] search_knowledge_bases 检索失败，返回空结果。",
                error,
            );
            return {
                knowledgeBases: [],
                hint: `Knowledge-base catalog search failed: ${message}. Retry later or use query_all_knowledge.`,
            };
        }
    },
};

export const queryKnowledgeToolDef: ToolDefinition<
    QueryKnowledgeInput,
    QueryKnowledgeOutput
> = {
    name: queryKnowledgeToolName,
    description:
        "Retrieve chunks from one knowledge base (by id). Use an id from search_knowledge_bases. When the target base is uncertain, use query_all_knowledge instead of probing bases one by one. Returns relevant chunks with kbId, kbName, chunkId, text, title, source, metadata, and scope.",
    inputSchema: queryKnowledgeInputSchema,
    outputSchema: queryKnowledgeOutputSchema,
    execute: async ({ id, query, limit, scope }) => {
        try {
            await ensureSearch();
            const result = await queryKnowledgeById(
                id,
                query,
                limit ?? DEFAULT_LIMIT,
                scope ?? "all",
            );

            return {
                kbId: result.kbId,
                scope: result.scope,
                chunks: result.chunks,
            };
        } catch (error) {
            return {
                chunks: [],
                error: errorMessage(error),
                hint: "Call search_knowledge_bases first to obtain a valid id.",
            };
        }
    },
};

export const queryAllKnowledgeToolDef: ToolDefinition<
    QueryAllKnowledgeInput,
    QueryAllKnowledgeOutput
> = {
    name: queryAllKnowledgeToolName,
    description:
        "Retrieve chunks across available knowledge bases. Use when a required fact, constraint, or historical decision is missing, when a preference/convention decides the approach, or when checking consistency. KBs store private preferences and constraints—not tool manuals or general reference. scope filters all/project/global. Returns ranked chunks across all matching KBs; if you know exactly one target KB, prefer query_knowledge with its id. Do not use for tool usage (use search_skills or the tool schema).",
    inputSchema: queryAllKnowledgeInputSchema,
    outputSchema: queryAllKnowledgeOutputSchema,
    execute: async ({ query, limit, scope }) => {
        try {
            await ensureSearch();
            const chunks = await queryAllKnowledge(
                query,
                limit ?? DEFAULT_LIMIT,
                0,
                scope ?? "all",
            );

            return {
                chunks,
                hint:
                    chunks.length > 0
                        ? undefined
                        : NO_KB_CHUNK_HINT,
            };
        } catch (error) {
            return {
                chunks: [],
                error: errorMessage(error),
                hint: "Confirm knowledge bases are available; if the target id is known, prefer search_knowledge_bases + query_knowledge.",
            };
        }
    },
};

export const manageProjectKnowledgeBaseToolDef: ToolDefinition<
    ManageProjectKnowledgeBaseInput,
    ManageProjectKnowledgeBaseOutput
> = {
    name: manageProjectKnowledgeBaseToolName,
    description:
        "Manage only project-level knowledge bases; global KBs are read-only. Actions: get (returns id/name/description/files/arbitrary meta), create (name and description required; optional id/meta/file/content — pass content directly to seed the KB with a whole document/book), update (name/description/meta), delete, write_file (whole-document input — replace or append), remove_file. Arbitrary meta is a JSON object stored in meta.json — treat a KB's meta as a document store (tables/records). Reserved keys name/desc/files/disabled are managed by fields; meta is not indexed for retrieval. To list existing project KBs, call search_knowledge_bases with scope='project' and an empty query, then pass the returned id here.",
    inputSchema: manageProjectKnowledgeBaseInputSchema,
    outputSchema: manageProjectKnowledgeBaseOutputSchema,
    execute: async (input) => {
        try {
            switch (input.action) {
                case "get": {
                    const id = requireKbId(input.id);
                    return toManageOutput(
                        await getProjectKnowledgeBase(id),
                    );
                }
                case "create": {
                    return toManageOutput(
                        await createProjectKnowledgeBase({
                            id: input.id,
                            name: input.name ?? "",
                            description: input.description ?? "",
                            meta: input.meta,
                            file: input.file,
                            content: input.content,
                        }),
                    );
                }
                case "update": {
                    const id = requireKbId(input.id);
                    if (
                        input.name === undefined &&
                        input.description === undefined &&
                        input.meta === undefined &&
                        !input.replaceMeta
                    ) {
                        throw new Error(
                            "update requires name, description, or meta.",
                        );
                    }
                    return toManageOutput(
                        await updateProjectKnowledgeBase({
                            id,
                            name: input.name,
                            description: input.description,
                            meta: input.meta,
                            replaceMeta: input.replaceMeta,
                        }),
                    );
                }
                case "delete": {
                    const id = requireKbId(input.id);
                    await deleteProjectKnowledgeBase(id);
                    return { ok: true, id, deleted: true };
                }
                case "write_file": {
                    const id = requireKbId(input.id);
                    return toManageOutput(
                        await writeProjectKnowledgeFile({
                            id,
                            file: input.file ?? "",
                            content: input.content ?? "",
                            mode: input.mode,
                        }),
                    );
                }
                case "remove_file": {
                    const id = requireKbId(input.id);
                    return toManageOutput(
                        await removeProjectKnowledgeFile({
                            id,
                            file: input.file ?? "",
                        }),
                    );
                }
                default:
                    return {
                        ok: false,
                        error: `Unknown action: ${String(input.action)}`,
                    };
            }
        } catch (error) {
            return {
                ok: false,
                error: errorMessage(error),
                hint: "Use search_knowledge_bases with scope:'project' for project ids. Global KBs are read-only.",
            };
        }
    },
};

export const searchSkillsTool = buildAiTool(searchSkillsToolDef);
export const loadSkillTool = buildAiTool(loadSkillToolDef);
export const searchKnowledgeBasesTool = buildAiTool(
    searchKnowledgeBasesToolDef,
);
export const queryKnowledgeTool = buildAiTool(queryKnowledgeToolDef);
export const queryAllKnowledgeTool = buildAiTool(
    queryAllKnowledgeToolDef,
);