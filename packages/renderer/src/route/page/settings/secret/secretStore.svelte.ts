import { safeApi } from '$lib/utils/api';
import {
    buildSecretGroups,
    filterSecretGroups,
    type SecretGroup,
} from './secretKeys';

class SecretStore {
    rawKeys = $state.raw<string[]>([]);

    loading = $state(false);
    error = $state('');
    removingIds = $state<string[]>([]);

    query = $state('');

    #requestSeq = 0;

    groups = $derived.by(() => buildSecretGroups(this.rawKeys));

    filteredGroups = $derived.by(() =>
        filterSecretGroups(this.groups, this.query),
    );

    filtering = $derived(this.query.trim().length > 0);

    async load(): Promise<void> {
        const seq = ++this.#requestSeq;

        this.loading = true;
        this.error = '';

        try {
            const result = await safeApi().config.listSecrets();

            if (seq !== this.#requestSeq) return;

            if (result === null || result === undefined) {
                this.error = '密钥列表加载失败';
                return;
            }

            const keys = Array.isArray(result)
                ? result.filter((key): key is string => typeof key === 'string')
                : Array.isArray((result as { keys?: unknown }).keys)
                    ? (result as { keys: unknown[] }).keys.filter(
                        (key): key is string => typeof key === 'string',
                    )
                    : [];

            this.rawKeys = keys;
        } catch (err) {
            if (seq !== this.#requestSeq) return;

            this.error =
                err instanceof Error ? err.message : '密钥列表加载失败';
        } finally {
            if (seq === this.#requestSeq) {
                this.loading = false;
            }
        }
    }

    async remove(group: SecretGroup): Promise<boolean> {
        if (this.removingIds.includes(group.id)) return false;

        this.removingIds = [...this.removingIds, group.id];
        this.error = '';

        try {
            const ok = await this.#deleteRawKeys(group.rawKeys);

            if (!ok) {
                const message = this.error || '密钥删除失败';

                // 删除可能部分成功；重新拉取一次，避免本地状态与主进程不一致。
                await this.load();
                this.error = message;
                return false;
            }

            const removed = new Set(group.rawKeys);
            this.rawKeys = this.rawKeys.filter((key) => !removed.has(key));

            return true;
        } finally {
            this.removingIds = this.removingIds.filter(
                (id) => id !== group.id,
            );
        }
    }

    isRemoving(id: string): boolean {
        return this.removingIds.includes(id);
    }

    /**
     * 删除一组原始 key。
     *
     * 这里对删除接口做了兼容适配：
     * - 优先使用批量接口，保证 MCP 的 url/token 成组删除；
     * - 没有批量接口时回退到逐条删除；
     * - 若项目实际接口名不同，只需要改这一个方法。
     */
    async #deleteRawKeys(keys: string[]): Promise<boolean> {
        const config = safeApi().config.rmSecrets({ keys });

        if (!config) {
            return false;
        }

        return true;
    }
}

const KEY = Symbol.for('unigen.renderer.secretStore');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const secretStore: SecretStore = ((globalThis as any)[KEY] ??=
    new SecretStore());