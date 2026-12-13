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
    searchSkillsToolName
} from "../names.js";
import {
    listAllKnowledgeBases,
    queryAllKnowledge,
    queryKnowledgeById,
    searchKnowledgeCatalogAcross,
} from "./knowledge.js";
import { DEFAULT_LIMIT, rerankCandidates } from "./shared.js";
import {
    candidateSearchText,
    isWebSkillCandidate,
    loadSkillById,
    searchSkillsAcross,
    type SkillSearchCandidate,
} from "./skill.js";

const NO_SKILL_HINT =
    "No matching skill found. Rephrase the capability description, or confirm " +
    "the capability is provided as a skill. Do not retry with synonyms.";

const NO_KB_HINT =
    `No matching knowledge base found for this topic. The knowledge base stores personal preferences, project constraints, historical decisions, and private facts — not general reference — so a general concept may not be covered here. Rephrase the topic, or if you already know the base id, call query_knowledge directly. To search across all bases without choosing one, use query_all_knowledge.`;

const NO_KB_CHUNK_HINT =
    "No knowledge chunks retrieved. The knowledge base may be empty, or the " +
    "query does not match its content.";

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

const kbRefSchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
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
});

const queryKnowledgeOutputSchema = z.object({
    kbId: z.string().optional(),
    chunks: z.array(chunkOutputSchema),
    error: z.string().optional(),
    hint: z.string().optional(),
});

const queryAllKnowledgeOutputSchema = z.object({
    chunks: z.array(chunkOutputSchema),
    error: z.string().optional(),
    hint: z.string().optional(),
});

function buildSearchSkillsInputSchema() {
    const isChina = stableConfig().get("isChina");

    return z.object({
        query: z
            .string()
            .min(1)
            .describe(
                `Description of the capability or task scenario, e.g. "extract tables from PDF steps", "code review workflow". Do not pass a skill name. Use concise keywords for the query.` +
                (isChina ? " Prefer Chinese keywords for the query." : ""),
            ),
        limit: z
            .number()
            .int()
            .min(1)
            .max(20)
            .optional()
            .describe(`Maximum number of skills to return. Default 8.`),
        searchInternet: z
            .boolean()
            .optional()
            .describe(
                `Whether to also search the public internet skill catalog. Default false. ` +
                `When true, results may include web skills whose id starts with "webskill:". ` +
                `Load them with load_skill exactly like local skills.`,
            ),
    });
}

const loadSkillInputSchema = z.object({
    id: z
        .string()
        .min(1)
        .describe(
            "Skill id returned by search_skills. May be a local id or a webskill:... internet id. Do not construct it yourself.",
        ),
    path: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
            `Only when the skill body or description instructs loading an extension file. Path relative to the skill directory; must not be absolute or escape the directory. When set, returns that file's content instead of the skill body. Omit on the first call.`,
        ),
});

const searchKnowledgeBasesInputSchema = z.object({
    query: z
        .string()
        .trim()
        .describe(
            `Topic covered by the target knowledge base, e.g. "project architecture conventions", "user writing preferences", "deployment constraints". This is a topic, not a specific question — use query_knowledge or query_all_knowledge for questions. Leave empty to list all available knowledge bases and assess whether any covers a topic of interest.`,
        ),
    limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Maximum number of knowledge bases to return. Default 8."),
});

const queryKnowledgeInputSchema = z.object({
    id: z
        .string()
        .min(1)
        .describe("Knowledge-base id returned by search_knowledge_bases. Do not construct it yourself."),
    query: z
        .string()
        .min(1)
        .describe(`Natural-language question to search within this knowledge base, e.g. "what is the API versioning policy".`),
    limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Maximum number of chunks to return. Default 8."),
});

const queryAllKnowledgeInputSchema = z.object({
    query: z
        .string()
        .min(1)
        .describe(`Natural-language expression of the information gap or preference question, e.g. "project convention for error log format", "preferred commit message style", "deployment constraints for this service". Do not put tool usage, schema definitions, or generic concept questions here.`),
    limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Maximum number of chunks to return. Default 8."),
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

export const searchSkillsToolDef: ToolDefinition<
    SearchSkillsInput,
    SearchSkillsOutput
> = {
    name: searchSkillsToolName,
    description:
        'Search the skill index for a reusable capability. Use when you need a procedure, method, workflow, or best practice for a node, or when unsure whether an existing skill covers it. Do not use to find tools (use search_tools) or facts/preferences (use query_all_knowledge). Describe the capability or task scenario using concise keywords; do not guess skill names. Returns: id, name, description, ranked by relevance. On a hit, call load_skill with the id. Do not infer skill content from name. Set searchInternet: true to also search the public internet skill catalog; internet skill ids use the webskill: prefix and are loaded with the same load_skill interface. When searchInternet is true, internet results define the relevance order; if a local skill has the same name as an internet result, the local version is shown at that position instead (no duplicate), and remaining local skills are appended after internet results.',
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

        // web 与本地候选进入同一次 rerank；rerankCandidates 在 rerank
        // 未启用 / 失败 / 空文本时按输入顺序回退到前 limit 个。
        // 该输入顺序以网络检索结果为主排序（本地 search score 不可靠）：
        // 本地同名项已由 searchSkillsAcross 占位到网络结果原本的位置，
        // 未匹配到网络的本地项追加在尾部。因此 rerank 失效时仍能保证
        // 高相关网络结果优先、本地同名项不被截断。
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
                    "If the capability may come from the public internet skill catalog, retry with searchInternet: true.",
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
    description: `Load a skill body, or read an extension file inside a loaded skill's directory. Use when search_skills returned a matching id and you need the body to follow the method. Do not guess content from name, and do not construct an id without search_skills. Web skill ids returned by search_skills with searchInternet: true are downloaded and installed automatically on first load; keep using this exact same interface. Returns: with no path, the skill body in text; with path, the Markdown content of that file relative to the skill directory, not the skill body.`,
    inputSchema: loadSkillInputSchema,
    outputSchema: loadSkillOutputSchema,
    execute: async ({ id, path: relativePath }) => {
        try {
            return await loadSkillById(id, relativePath);
        } catch (error) {
            return {
                found: false,
                error: errorMessage(error),
                hint: `Confirm the id comes from search_skills and that path is a relative path inside the skill directory.`,
            };
        }
    },
};

export const searchKnowledgeBasesToolDef: ToolDefinition<
    SearchKnowledgeBasesInput,
    SearchKnowledgeBasesOutput
> = {
    name: searchKnowledgeBasesToolName,
    description: `The knowledge base stores personal preferences and private knowledge — user preferences, project constraints, historical decisions, and private facts — not tool manuals or general reference. This tool searches its catalog, not chunks: it returns available knowledge bases with their id, name, and description. Use when (1) a fact, constraint, historical decision, or preference is needed but you don't know which base covers it, so the base must be located before calling query_knowledge; (2) you want to confirm whether a topic is already covered by an existing base; or (3) query is empty, to list all available bases and assess coverage. Do not use to retrieve chunks — call query_knowledge (one known base) or query_all_knowledge (all bases, when the target is unknown) — for tool usage (use search_skills or the tool schema), or for general concept questions, since this knowledge base is private, not an encyclopedia. Returns: id, name, description per base; all entries when query is empty, otherwise ranked by relevance.`,
    inputSchema: searchKnowledgeBasesInputSchema,
    outputSchema: kbSearchOutputSchema,
    execute: async ({ query, limit }) => {
        try {
            await ensureSearch();

            const finalLimit = limit ?? DEFAULT_LIMIT;
            const q = query.trim();

            if (!q) {
                const all = await listAllKnowledgeBases(finalLimit);
                const knowledgeBases = all.map((item) => ({
                    id: String(item.row.id),
                    name: String(item.row.name),
                    description: String(item.row.description),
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
                hint: `Knowledge-base catalog search failed: ${message}. Retry later; if it persists, rephrase the topic. If the target base is already known, call query_knowledge directly; otherwise use query_all_knowledge to search across all available bases without selecting one first.`,
            };
        }
    },
};

export const queryKnowledgeToolDef: ToolDefinition<
    QueryKnowledgeInput,
    QueryKnowledgeOutput
> = {
    name: queryKnowledgeToolName,
    description: `Retrieve chunks from one specified knowledge base. Use when you already have a knowledge-base id from search_knowledge_bases and the fact or preference is known to live in that base. Do not call without an id, and do not probe multiple bases one by one when the target is uncertain; use query_all_knowledge instead. Returns: chunks ranked by relevance, each with kbId, kbName, chunkId, text, title, source, metadata.`,
    inputSchema: queryKnowledgeInputSchema,
    outputSchema: queryKnowledgeOutputSchema,
    execute: async ({ id, query, limit }) => {
        try {
            await ensureSearch();
            const result = await queryKnowledgeById(
                id,
                query,
                limit ?? DEFAULT_LIMIT,
            );

            return {
                kbId: result.kbId,
                chunks: result.chunks,
            };
        } catch (error) {
            return {
                chunks: [],
                error: errorMessage(error),
                hint: `Call search_knowledge_bases first to obtain a valid id.`,
            };
        }
    },
};

export const queryAllKnowledgeToolDef: ToolDefinition<
    QueryAllKnowledgeInput,
    QueryAllKnowledgeOutput
> = {
    name: queryAllKnowledgeToolName,
    description: `Retrieve chunks from all available knowledge bases. The knowledge base stores personal preferences, project constraints, historical decisions, and private facts — not tool manuals or general reference. Use when any of the following holds: (1) a fact, constraint, or historical decision required to complete the current node is missing from context; (2) more than one valid approach exists and user preference or project convention decides which; (3) you need to confirm whether a claim is consistent with an established preference or constraint. Do not use for tool usage (use search_skills or the tool schema), and do not defer to post-failure correction — this tool provides preferences and private constraints before action. Returns: chunks ranked by relevance across all bases, each with kbId, kbName, chunkId, text, title, source, metadata.`,
    inputSchema: queryAllKnowledgeInputSchema,
    outputSchema: queryAllKnowledgeOutputSchema,
    execute: async ({ query, limit }) => {
        try {
            await ensureSearch();
            const chunks = await queryAllKnowledge(
                query,
                limit ?? DEFAULT_LIMIT,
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
                hint: `Confirm the knowledge bases are available; if the target base is known, prefer search_knowledge_bases + query_knowledge.`,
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