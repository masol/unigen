import { diagnosticsStore } from "$lib/store/diagnostics.svelte";

/**
 * 接线全局诊断 store。
 *
 * 只需在应用启动早期调用一次：接入 evtbus 的 `task:update` 与 `toast` 事件，
 * 将 warn / error 级别的信息纳入持久诊断面板。
 * 调用幂等，可安全在 HMR / 重载场景下重复执行。
 */
export function setupDiagnostics(): void {
    diagnosticsStore.init();
}