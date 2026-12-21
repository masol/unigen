// packages/main/src/libs/store/channels.schema.ts
/**
 * 通道配置的 JSON Schema（落盘于 `AppConfig.channels`）。
 *
 * 设计：
 *   - 用户配置**只记录非默认值**；
 *   - schema 层面对 `authenticated` 必填、其余可选；
 *   - `type` 是判别字段，决定由哪个 provider 构建实例；
 *   - `type` 的枚举值经 `CHANNEL_TYPES` **派生于 types/shared/channels.ts**
 *     （与 orpc zod schema 共享唯一真相，避免双处维护）。
 *
 * 语义变更（相对旧版）：
 *   - **移除 `enabled`**（不再有用户开关字段）；
 *   - **新增 `authenticated`**（必填，代表是否已登录）；
 *   - 是否启动通道由 `authenticated && 有效 agentDir` 联合判定，不在此 schema 表达。
 *
 * 多通道类型时改为：
 *   export const channelSchema = { oneOf: [wechatChannelSchema, ...] };
 * 本层受访结构零侵入。
 *
 * ⚠ 迁移提醒：
 *   当前 `wechatChannelSchema.type.enum` 直接从 `CHANNEL_TYPES` 派生 ——
 *   这在「单类型阶段」下等价于 `['wechat']`，语义 OK。但当 `CHANNEL_TYPES`
 *   扩展为多类型时，需把 **per-type schema 的 `type.enum` 改回各自窄 enum**
 *   （例如 `wechatChannelSchema.type.enum: ['wechat']`，`qqChannelSchema.type.enum:
 *   `['qq']`），并由 `channelSchema = { oneOf: [...] }` 做全局聚合；
 *   否则单个 per-type schema 会误收其他类型的取值。
 */

import { CHANNEL_TYPES } from '$types/shared/channels.js';

const wechatChannelSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'authenticated'],
    properties: {
        type: { type: 'string', enum: [...CHANNEL_TYPES] },
        authenticated: { type: 'boolean', default: false },
        agentDir: { type: 'string', minLength: 1 },
    },
} as const;

/**
 * 通道配置项 schema。
 *
 * 单类型阶段直接等价于 `wechatChannelSchema`；新增通道类型时改成
 * `{ oneOf: [wechatChannelSchema, ...] }`，对 `store/schema.ts` 零侵入。
 */
export const channelSchema = wechatChannelSchema;