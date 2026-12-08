// packages/main/src/libs/search/skill/download-handle.ts
//
// 会话级下载句柄生成。
//
// 抽为独立文件的原因：
// - `SkillSearchRawHit` 不再要求 provider 自带 `downloadHandle`，改由聚合层
//   按 `source + id` 统一生成 → 所有源的句柄格式一致、可预期，避免某个
//   provider（历史上就是 Meyo）漏生成导致的 `downloadHandle` 缺失；
// - 避免 `skill-hub.ts` 与各 provider 各自实现一份 `toHandle`（此前存在三份）。
import { createHash } from 'node:crypto';

/**
 * 会话级下载句柄：sha1 短摘要。
 *
 * - 稳定、幂等：同一 `(source, id)` 永远返回同一 handle；
 * - 不含 token：可安全地暴露给上层 / 落日志；
 * - 落点约定：`toHandle(\`${source}:${id}\`)`。
 */
export function toHandle(seed: string): string {
    return createHash('sha1').update(seed).digest('hex').slice(0, 16);
}