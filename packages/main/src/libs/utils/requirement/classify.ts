// packages/main/src/libs/utils/requirement/classify.ts
//
// 主进程侧的模型能力粗分类：仅依据模型 id 的字面信息，判断模型所属的
// “功能类别”（embedding / rerank / image / video / tts / asr / bgm / mt / g3d）。
//
// 与 renderer 侧 `feature.ts` 的差异：
// - 只做类别判断，不做 inctx / outctx / score / abilities 的完整推导；
// - 主进程无法读取 provider 的元信息，因此不依赖 BASE_MODELS 厂商表；
// - 命名规则结构与 `feature.ts` 保持一致（token 优先 → 正则兜底），
//   便于两端在语义上对齐；如需扩展类别，仅改动本文件即可。
//
// 使用场景：requirement 模块在“候选模型必须满足某个能力标签”时，
// 对远端 `/models` 拉回的模型 id 做快速归类，决定是否值得纳入候选。

import { ModelTags } from "$types/shared/model.js";

/** 拆分模型 id 的词元分隔符。与 renderer 侧 feature.ts 一致。 */
const TOKEN_SPLIT_RE = /[-_/.:@\s]+/;

/**
 * 词元 → 类别的映射表。
 *
 * 命名规范的现代模型普遍用分隔符标注类别，例如：
 *   text-embedding-v4 / bge-reranker-v2-m3 / wenxin-rerank /
 *   hunyuan-image / wan2.2-t2v-plus / qwen-tts / funasr / whisper-1
 * 词元精确匹配可以避免 `imagen` 之类专有名词的 substring 误伤。
 */
const TOKEN_CATEGORY_MAP: Readonly<Record<string, ModelTags>> = {
    // —— embedding（含 embeding 拼写）——
    embedding: ModelTags.Embedding,
    embeddings: ModelTags.Embedding,
    embeding: ModelTags.Embedding,
    embed: ModelTags.Embedding,
    // —— rerank ——
    rerank: ModelTags.Rerank,
    reranker: ModelTags.Rerank,
    // —— image ——
    image: ModelTags.ImageGeneration,
    t2i: ModelTags.ImageGeneration,
    i2i: ModelTags.ImageGeneration,
    dalle: ModelTags.ImageGeneration,
    // —— video ——
    video: ModelTags.VideoGeneration,
    t2v: ModelTags.VideoGeneration,
    i2v: ModelTags.VideoGeneration,
    // —— tts ——
    tts: ModelTags.AudioGeneration,
    t2s: ModelTags.AudioGeneration,
    // —— asr ——
    asr: ModelTags.AudioUnderstanding,
    stt: ModelTags.AudioUnderstanding,
    s2t: ModelTags.AudioUnderstanding,
    // —— bgm ——
    bgm: ModelTags.BGM,
    // —— mt ——
    mt: ModelTags.MT,
    translation: ModelTags.MT,
    translate: ModelTags.MT,
    translator: ModelTags.MT,
    // —— g3d ——
    g3d: ModelTags.G3D,
    "3d": ModelTags.G3D,
    hyper3d: ModelTags.G3D,
    hitem3d: ModelTags.G3D,
};

/**
 * 类别优先级：多词元同时命中时按此顺序消歧。
 * 与 renderer 侧保持一致；embedding / rerank 优先于 image/video 是有意的：
 * 语义上 embedding 模型的 id 中几乎不会出现 image/video 等词，
 * 反之亦然，因此顺序不影响正确性，仅用于防御极端命名。
 */
const CATEGORY_PRIORITY: ReadonlyArray<ModelTags> = [
    ModelTags.Embedding,
    ModelTags.Rerank,
    ModelTags.VideoGeneration,
    ModelTags.ImageGeneration,
    ModelTags.AudioUnderstanding,
    ModelTags.AudioGeneration,
    ModelTags.BGM,
    ModelTags.MT,
    ModelTags.G3D,
];

/**
 * 正则兜底：覆盖无分隔词的专有名称。
 * 顺序敏感——更具体的模式必须放在前面。
 */
const CATEGORY_SIGNALS: ReadonlyArray<{ tag: ModelTags; re: RegExp }> = [
    {
        tag: ModelTags.Embedding,
        // 覆盖 embed / embedding / embeding / embed- / -embed / bge 前缀
        re: /(?:^|[-_/.])embed(?:ding|ings?)?(?:[-_./-]|$)|^bge(?!-reranker)/,
    },
    {
        tag: ModelTags.Rerank,
        re: /reranker|^rerank\b|-rerank-|rerank\./,
    },
    {
        tag: ModelTags.AudioGeneration,
        re: /\btts\b|\bt2s\b|text[-_]to[-_]speech|-tts-|^tts[-_]|tts\.|tts-|parler|elevenlabs|eleven-|bark\b|^speech[-_]synth|speechsynth/,
    },
    {
        tag: ModelTags.AudioUnderstanding,
        re: /\basr\b|\bs2t\b|speech[-_]to[-_]text|\bwhisper\b|\bstt\b|asr-|asr\.|^asr[-_]|\bvosk\b|\bdeepspeed[-_]asr/,
    },
    {
        tag: ModelTags.VideoGeneration,
        re: /text[-_]to[-_]video|\bt2v\b|video[-_]generation|^video[-_]gen|\bkling\b|\brunway\b|\bpika\b|\bluma\b|cogvideo|seedance|\bveo\b|\bsora\b|wan2|wan[-_]video|hunyuan[-_]video/,
    },
    {
        tag: ModelTags.ImageGeneration,
        re: /image[-_]generation|^image[-_]gen|\bt2i\b|text[-_]to[-_]image|dall-?e|\bimagen\b|cogview|\bflux\b|diffusion|seedream|^draw|paint|wanx|qwen[-_]image|hunyuan[-_]image|sdxl|midjourney/,
    },
    {
        tag: ModelTags.BGM,
        re: /\bbgm\b|background[-_]?music|jukebox|musicgen/,
    },
    {
        tag: ModelTags.MT,
        re: /(?:^|[-_/])mt(?:[-_./]|$)|translat/,
    },
    {
        tag: ModelTags.G3D,
        re: /\bg3d\b|hyper3d|hitem3d|(?<![a-zA-Z])3d(?![a-zA-Z])/,
    },
];

/**
 * 判定模型 id 属于哪个功能类别。
 *
 * 返回 `null` 表示“看起来是 LLM / 未知类别”，不属于任何功能类模型。
 * 判定顺序：
 *   1. 词元精确匹配（优先，覆盖命名规范）；
 *   2. 正则兜底（覆盖专有名称）。
 */
export function classifyModelId(modelId: string): ModelTags | null {
    if (!modelId || typeof modelId !== "string") return null;
    const lower = modelId.trim().toLowerCase();
    if (!lower) return null;

    // 1. 词元精确匹配
    const tokens = lower.split(TOKEN_SPLIT_RE).filter(Boolean);
    const hits = new Set<ModelTags>();
    for (const tok of tokens) {
        const tag = TOKEN_CATEGORY_MAP[tok];
        if (tag) hits.add(tag);
    }
    if (hits.size > 0) {
        for (const tag of CATEGORY_PRIORITY) {
            if (hits.has(tag)) return tag;
        }
    }

    // 2. 正则兜底
    for (const { tag, re } of CATEGORY_SIGNALS) {
        if (re.test(lower)) return tag;
    }

    return null;
}

/**
 * 快捷谓词：模型 id 是否属于给定类别。
 * 传 `null` 时返回“非任何已知类别”，即 LLM 或未知。
 */
export function isCategoryModel(
    modelId: string,
    category: ModelTags | null,
): boolean {
    return classifyModelId(modelId) === category;
}

/** 便捷导出：模型是否为 embedding。 */
export function isEmbeddingModelId(modelId: string): boolean {
    return classifyModelId(modelId) === ModelTags.Embedding;
}

/** 便捷导出：模型是否为 rerank。 */
export function isRerankModelId(modelId: string): boolean {
    return classifyModelId(modelId) === ModelTags.Rerank;
}