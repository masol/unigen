// packages/renderer/src/lib/utils/chat/begin-chat.ts
//
// 「立即开始对话」——全局入口占位。
//
// 语义（供调用方及未来实现参考，不强制）：
//   1. 项目未打开 → 静默终止，不产生任何提示；
//   2. 当前路由不是对话工作台 → `push("/")` 跳转过去；
//      对话页 ChatInput 在 onMount 中会自行 `textarea.focus()`，
//      因此此处无需额外处理聚焦；
//   3. 已在对话工作台 → 直接聚焦输入框。
//
// 用途：供「命令中心 / 快捷键绑定 / 主进程 IPC / 系统托盘」等外部入口
// 统一收敛为同一个动作，避免各调用方各自实现跳转与聚焦细节。
//
// 待补依赖（实现时按需引入，避免目前成为互依循环）：
//   - 路由跳转：`import { push } from "@keenmate/svelte-spa-router";`
//   - 项目状态：`import { projectStore } from "$lib/store/project.svelte";`
//   - 输入框聚焦：让 `ChatInput` 对外 `export function focus()`，
//     `Workbench` 通过 `bind:this` 持实例后转发，或直接按 aria-label 查询：
//       document
//         .querySelector<HTMLTextAreaElement>('textarea[aria-label="消息输入框"]')
//         ?.focus();
//
// 说明：留空是有意为之——跳转与聚焦的时序（push 后组件可能尚未挂载）
// 需要与具体路由实现协商，此处不固化实现，避免后续返工。
//

import { sessionStore } from "$lib/store/local/session.store.svelte";
import { projectStore } from "$lib/store/project.svelte";
import { location, push } from "@keenmate/svelte-spa-router";


async function gotoChatPage(): Promise<void> {
    if (location() !== "/") {
        await push("/");
    }
    document.getElementById("chat-input")?.focus();

}

// TODO: 由调用方（命令中心 / IPC / 快捷键）接入具体实现。
export async function beginChat(): Promise<void> {
    if (!projectStore.path) {
        return;
    }
    await gotoChatPage();
}


export async function newSession(): Promise<void> {
    if (!projectStore.path) {
        return;
    }
    await sessionStore.createSession();
    await gotoChatPage();
}