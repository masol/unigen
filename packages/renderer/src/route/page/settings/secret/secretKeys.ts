export const SECRET_KEY_PREFIX = 'key:v1:';

export type SecretCategory = 'mcp' | 'default';

export type SecretField = 'url' | 'token' | 'unknown';

export const SECRET_FIELD_LABELS: Record<SecretField, string> = {
    url: '端点',
    token: 'API Key',
    unknown: '其他',
};

export type SecretGroup = {
    /** 稳定分组 id，用于列表 key 与删除中状态。 */
    id: string;
    category: SecretCategory;
    /** 卡片上展示的可读标识：MCP 为服务 id，其它为 key:v1: 之后的完整内容。 */
    label: string;
    /** 实际需要删除的原始 key。MCP 授权可能包含 url/token 两个。 */
    rawKeys: string[];
    /** 该组实际存在的字段；其它类别为空。 */
    fields: SecretField[];
    /** 预计算的小写检索文本，避免每次筛选重复拼接。 */
    searchText: string;
};

type GroupAccumulator = {
    category: SecretCategory;
    label: string;
    rawKeys: Set<string>;
    fields: Set<SecretField>;
};

const MCP_CATALOG_PREFIX = 'mcp:catalog:';

/**
 * 解析 MCP 授权 key。
 *
 * 约定格式：
 *   key:v1:mcp:catalog:<id>:url
 *   key:v1:mcp:catalog:<id>:token
 *
 * id 允许包含冒号：字段后缀只从末尾识别，避免误伤 id 本身。
 */
function parseMcpPayload(payload: string): { id: string; field: SecretField } | null {
    if (!payload.startsWith(MCP_CATALOG_PREFIX)) return null;

    let rest = payload.slice(MCP_CATALOG_PREFIX.length);
    let field: SecretField = 'unknown';

    if (rest.endsWith(':url')) {
        field = 'url';
        rest = rest.slice(0, -4);
    } else if (rest.endsWith(':token')) {
        field = 'token';
        rest = rest.slice(0, -6);
    }

    return {
        id: rest || '(未命名)',
        field,
    };
}

function fieldOrder(field: SecretField): number {
    if (field === 'url') return 0;
    if (field === 'token') return 1;
    return 2;
}

function compareGroups(a: SecretGroup, b: SecretGroup): number {
    if (a.category !== b.category) return a.category === 'mcp' ? -1 : 1;
    return a.label.localeCompare(b.label, 'zh-Hans-CN');
}

/**
 * 原始 key → 展示分组。
 *
 * - MCP 授权按 `mcp:catalog:<id>` 合并：一个 id 一张卡片，删除时整组删除；
 * - 其它 key 把 `key:v1:` 之后的内容整体视为一个独立项，一张卡片一个 key。
 */
export function buildSecretGroups(rawKeys: string[]): SecretGroup[] {
    const groups = new Map<string, GroupAccumulator>();

    for (const rawKey of rawKeys) {
        if (!rawKey) continue;

        const payload = rawKey.startsWith(SECRET_KEY_PREFIX)
            ? rawKey.slice(SECRET_KEY_PREFIX.length)
            : rawKey;

        const mcp = parseMcpPayload(payload);

        if (mcp) {
            const id = `mcp:catalog:${mcp.id}`;
            const group = groups.get(id) ?? {
                category: 'mcp' as const,
                label: mcp.id,
                rawKeys: new Set<string>(),
                fields: new Set<SecretField>(),
            };

            group.rawKeys.add(rawKey);
            group.fields.add(mcp.field);
            groups.set(id, group);
            continue;
        }

        const label = payload || '(未命名)';
        const id = `default:${payload}`;
        const group = groups.get(id) ?? {
            category: 'default' as const,
            label,
            rawKeys: new Set<string>(),
            fields: new Set<SecretField>(),
        };

        group.rawKeys.add(rawKey);
        groups.set(id, group);
    }

    return Array.from(groups.entries())
        .map(([id, group]) => {
            const fields = Array.from(group.fields).sort(
                (a, b) => fieldOrder(a) - fieldOrder(b),
            );
            const rawKeyList = Array.from(group.rawKeys).sort();
            const categoryLabel =
                group.category === 'mcp'
                    ? 'MCP 授权 mcp catalog'
                    : '其他 默认 default';
            const fieldLabels = fields
                .map((field) => SECRET_FIELD_LABELS[field])
                .join(' ');
            const searchText = [
                group.label,
                categoryLabel,
                fieldLabels,
                ...rawKeyList,
            ]
                .join(' ')
                .toLowerCase();

            return {
                id,
                category: group.category,
                label: group.label,
                rawKeys: rawKeyList,
                fields,
                searchText,
            };
        })
        .sort(compareGroups);
}

/**
 * 本地搜索：所有词都必须命中（AND），大小写不敏感。
 */
export function filterSecretGroups(
    groups: SecretGroup[],
    query: string,
): SecretGroup[] {
    const terms = query.trim().toLowerCase().split(/\s+/g).filter(Boolean);
    if (terms.length === 0) return groups;

    return groups.filter((group) =>
        terms.every((term) => group.searchText.includes(term)),
    );
}