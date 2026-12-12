// packages/main/src/libs/coderuntime/tools/utils/lazy-ensure.ts
//
// 「工具调用时的懒安装 + 等待就绪」逻辑。
//
// 工作顺序（与 proc/shared.ts 的约定）：
//   1. 首行检查 enabled：
//        · enabled === false → 不走快路径；进入慢路径申请权限并启用；
//        · enabled === true  → 才允许调用 assertReady 快路径；
//   2. 快路径 assertReady 成功立即返回；
//   3. 慢路径：
//        · 有项目：先做「来源可用性」预检（与 UI 启用路径等价），再弹
//                  config 权限窗，**同时把本次要执行的内容**一并展示；
//                  同意后**永久写入** enabled = true（落盘后重启依然生效）；
//        · 无项目：**抛错**（无法弹权限，绝不静默启用）；
//   4. 触发 ensureEngine；
//   5. 以 evtbus 的 code-runtime:* 事件为主要就绪信号；
//      p-timeout 仅作为“事件可能丢失”的兜底：
//        - 每 90s 超时一次；
//        - 超时后检查状态：ready → 成功；failed/not_ready → 抛错；
//        - installing / interrupted / undefined → 继续等待，绝不因一次
//          超时就误判长安装失败；
//   6. 就绪后再次 assertReady，把状态回读到位。
//
// 为什么必须显式检查 enabled
// --------------------------
//   `RuntimeResolver.assertReady` 的语义是“尽力自愈”：状态为 not_ready /
//   failed / interrupted 时，会尝试探测系统已安装的运行时，并**写 ready**。
//   - 对于 bash 在 Linux/macOS 上 hasDefaultArchive === false，任何一次
//     assertReady 调用都会命中这条兜底分支，只要宿主机装了 bash，就会
//     “静默就绪”并被执行。
//   - 这就绕过了用户对 `codeRuntime.engines[id].enabled` 的显式意图。
//   因此懒安装入口必须先看 enabled，再决定能否进入快路径。
//
// 为什么无项目时拒绝而不是自动启用
// ----------------------------
//   历史实现是“无项目跳过权限、直接 set enabled”。这会把用户的
//   “我压根没启用 bash”这个事实静默改写为“已启用”，造成权限绕过。
//   本次修正：无项目 + 未启用 → 抛错，提示用户通过 UI 手动启用或先
//   打开项目再调用。这尊重用户显式意图，也避免权限系统被绕过。
//
// 为什么先做 assertInstallable 预检
// ------------------------------
//   `api/code::setRuntimeEnabled` 在写 `enabled = true` 之前先做
//   `assertInstallable(id)`：校验三种"可以安装"的来源
//     - 当前平台的 `install.archivePath` 有内置归档；
//     - 用户配置了 `archiveUrl`；
//     - 系统已安装（`detectSystemExecutable` 命中）。
//   三者皆无时直接报错。懒安装路径必须保持**同一套前置校验**，否则：
//     1. 当前环境装不上时，用户会先被弹权限窗——白弹一次；
//     2. `ensureEngine` 才在 `#stepValidate` 抛错、状态落 `failed`，
//        用户看到的语义顺序是"我授权了 => 启用失败"，与 UI 路径
//        "能装才能启用"不一致；
//     3. 未来 `assertInstallable` 增加新判定维度时（例如平台白名单、
//        许可证确认），懒安装路径会**静默漂移**。
//   把预检放在权限窗之前，效果是：装不上时不打扰用户、直接给可读错误；
//   能装时再走"弹权限 → 写配置 → 安装"。
//
// 为什么权限窗要展示“本次要执行的内容”
// ------------------------------------
//   只写“启用内建工具并下载运行环境”，用户无法判断接下来要做什么：
//   装完 bash 是否真的只会跑他看到的命令？会不会跑别的？
//   展示要执行的具体内容（命令 / 代码 / 下载 URL / 参数）后：
//     - 用户能在知情前提下决定是否授权；
//     - 即使某次调用的行为出乎意料，也留下了“授权时看到 X，实际
//       执行了 Y”的可追溯依据。
//   摘要只挑与“动作”相关的核心字段，**不展示** headers / env /
//   dependencies，避免在权限窗泄露 token 或引入无关信息。
//
// 为什么新增 `purpose` 参数（本次改进）
// ----------------------------------
//   工具调用场景（AI 请求）：`input` 是 AI 请求的工具入参（command /
//   code / url 等），`summarizeInputForPermission` 可以直接从里面筛
//   出「本次要执行的动作」展示给用户；
//   包管理场景（packages 层请求）：`input` 是包管理器的入参（id /
//   spec），不是「用户意图的自然语言描述」；此时展示 `input` 的展开会
//   让用户困惑（"安装 jq 的 code 是什么？"）。
//
//   因此提供 `purpose`：**调用方自行提供一句用户可读的意图描述**，
//   优先级高于 `input.summary`。
//     - 工具调用：不传 purpose（走 input.summary 兜底）；
//     - packages：传 `"安装软件包 jq（通过 uv）"`。
//
//   语义约定：
//     - `purpose` **只影响权限窗的展示文案**，**不影响**任何安装 /
//       就绪判断，也不写入任何状态；
//     - `purpose` 的拼装优先级：`purpose` > `input.summary`；二者**不
//       叠加**（避免重复展示）。
//
// 为什么写入必须用 immutable 写法
// ------------------------------
//   历史实现里写过：
//
//     const engines = cfg.engines ?? {};
//     engines[engineId] = { ...current, enabled: true };
//     stableConfig().set("codeRuntime", { ...cfg, engines });
//
//   `engines[engineId] = ...` 会**先 mutate** `stableConfig().get()` 返回的
//   内部对象（当实现返回引用而非深拷贝时），随后 `set(...)` 传入的对象
//   与内部“当前值”按值相等。若 `stableConfig().set` 内部有
//   `deepEqual(current, next) → skip` 这一常见优化，本次写入会被**跳过
//   落盘**：内存里 enabled = true（本次工具调用成功），但磁盘文件保持
//   enabled = false —— 重启后 renderer 走 listRuntimes() 读到旧值，
//   表现为“授权了但永远是 disable”。
//
//   与 `api/code::setRuntimeEnabled` 的写法保持一致，一次构造全新对象，
//   绕开 mutate 捷径：
//
//     const nextEngines = { ...engines, [engineId]: { ...current, enabled: true } };
//     stableConfig().set("codeRuntime", { ...cfg, engines: nextEngines });
//
// 并发语义
// ------
//   `CodeRuntimeManager.ensureEngine` 内部已用 `#inflight` 去重；本模块
//   只需要保证“多个工具调用并发等待同一事件”时不重复触发 ensure：
//   - 用 `pending` Map 存 `engineId → Promise<void>`；同一引擎并发调用
//     共享同一个等待 promise；
//   - 拿到就绪后立即从 Map 清除（下次调用会重新走 `assertReady` 快路径，
//     命中磁盘就不会再触发安装）。

import {
    codeRuntimeManager,
} from "$libs/coderuntime/manager/index.js";
import {
    getRunnerContextWithNull,
} from "$libs/project/controllers/runner.js";
import { stableConfig } from "$libs/store/stable.js";
import { requirePermission } from "$libs/tooldb/tools/permit-util.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { evtbus } from "$libs/utils/evtbus.js";
import Logger from "electron-log/main.js";
import pTimeout from "p-timeout";

/**
 * p-timeout 兜底检查间隔（毫秒）。
 *
 * 语义：不是安装超时，而是“每 90 秒醒来检查一次状态”。
 * 若状态仍是 installing / interrupted / undefined，则继续等待。
 */
const READY_CHECK_INTERVAL_MS = 90_000;

/**
 * input 摘要的字符上限（用于权限窗口展示）。
 *
 * 800 字符足以容纳常见的一屏命令 / 短脚本；过长时截断头尾，保留
 * “命令开头”和“响应/输出前的最后一步”这两段信息量最高的部分。
 */
const SUMMARY_MAX_CHARS = 800;

/**
 * 引擎 ID → 等待中的 promise（并发去重）。
 *
 * 语义：**同引擎**的多个工具调用共享同一个等待 promise；
 * 拿到结果后（无论成功失败）立即 delete。
 */
const pending = new Map<string, Promise<void>>();

/**
 * `ensureEngineReadyOrThrow` 的可选项。
 */
export interface EnsureEngineReadyOptions {
    /**
     * 本次工具调用要执行的 input（Zod 校验后的结构）。
     *
     * 仅用于权限确认窗口里展示“本次要执行什么”。**不参与**就绪 / 安装
     * 判断，也不写入任何状态；仅在 `requirePermission` 的 reason 里被
     * 引用一次。
     *
     * 若同时提供了 `purpose`，本字段被忽略（见 `purpose` 注释）。
     */
    input?: unknown;

    /**
     * 本次请求的「用户可读意图描述」（可选）。
     *
     * 用于非工具调用场景（例如 packages 包管理）向用户展示「为什么要
     * 弹这个权限窗」。**优先于 `input.summary`**。
     *
     * 语义：
     *   - 纯展示用，不影响任何安装 / 就绪判断；
     *   - 拼进 reason 后**不会**再追加 `input.summary`（避免重复展示）；
     *   - 应由调用方提供一句简短、用户可读的话（例如
     *     `"安装软件包 jq（通过 uv）"`）。
     *
     * 未提供时：退回到 `summarizeInputForPermission(input)` 的摘要展示
     * （与历史行为一致，供工具调用场景使用）。
     */
    purpose?: string;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 读取“用户是否显式启用了该引擎”。
 *
 * 这是懒安装的第一道闸口。**不能省略**：`RuntimeResolver.assertReady`
 * 的系统兜底自愈在未启用时同样会跑，并**改写状态为 ready**——绕过
 * 用户的启用意图。
 */
function isEngineEnabled(engineId: string): boolean {
    return (
        stableConfig().get("codeRuntime")?.engines?.[engineId]?.enabled ===
        true
    );
}

/** 只读状态查询：返回 `undefined` 表示状态未初始化。 */
function readState(engineId: string): string | undefined {
    return codeRuntimeManager.getState(engineId)?.state;
}

function isTimeoutError(error: unknown): boolean {
    return error instanceof Error && error.name === "TimeoutError";
}

/**
 * 已启用 + 已就绪：直接进入后续步骤。
 *
 * **调用方必须先校验 enabled**；本函数不再重复检查（保持“就绪探测”单一
 * 职责）。`assertReady` 内部的磁盘自愈 / 系统兜底自愈都是 enabled 场景
 * 下才合理的语义。
 */
async function tryFastPath(engineId: string): Promise<boolean> {
    try {
        await codeRuntimeManager.assertReady(engineId);
        return true;
    } catch {
        return false;
    }
}

// ── input 摘要（用于权限窗口） ─────────────────────────────────

function readString(v: unknown): string {
    return typeof v === "string" ? v.trim() : "";
}

/**
 * 字符串中段截断：保留头 40% + 尾 60%。
 *
 * 为什么不用 `limitOutput`：
 *   - `limitOutput` 面向 stderr（排错信息集中在尾部），尾部权重 80%；
 *   - 权限窗展示的“命令 / 代码”，其语义头部与末尾同样重要（如 bash 的
 *     `for ... do ... done` 结构，开头决定语义、结尾决定范围），40/60 更
 *     能覆盖两侧信息；
 *   - 使用**同一套**截断函数会让输出在不同场景间的可读性差异变得不直观。
 *   因此独立实现一个轻量版，不做复用。
 */
function truncateMiddle(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    const omitted = text.length - maxChars;
    const headChars = Math.floor(maxChars * 0.4);
    const tailChars = maxChars - headChars;
    return (
        text.slice(0, headChars) +
        `\n...（已截断 ${omitted} 个字符）...\n` +
        text.slice(-tailChars)
    );
}

/**
 * 把 input 里与“本次要执行什么”相关的字段抽出来，拼成一段可读文本。
 *
 * 字段选择与内建 5 个工具的实际 schema 一一对应：
 *   - bash      ：`command`
 *   - python    ：`code` / `script_path`
 *   - nodejs    ：`code` / `script_path`
 *   - aria2     ：`url` + `save_path`
 *   - ffmpeg    ：`args` / `path`（probe_media 的 `path`）
 *
 * **不展示**：`headers`（可能含 Authorization / Cookie / token）、
 * `env`（可能含密钥）、`dependencies`（无关且长）。这条边界是有意的，
 * 避免权限窗成为泄露载体。
 *
 * 返回空字符串表示“没有可展示的核心字段”（例如未来出现只依赖
 * engine 本身的工具）；调用方据此退回单一 reason。
 */
function summarizeInputForPermission(input: unknown): string {
    if (!input || typeof input !== "object") return "";
    const rec = input as Record<string, unknown>;
    const parts: string[] = [];

    const command = readString(rec.command);
    if (command) {
        parts.push(`命令：\n${truncateMiddle(command, SUMMARY_MAX_CHARS)}`);
    }

    const code = readString(rec.code);
    if (code) {
        parts.push(`代码：\n${truncateMiddle(code, SUMMARY_MAX_CHARS)}`);
    }

    const scriptPath = readString(rec.script_path);
    if (scriptPath) {
        parts.push(`脚本：${scriptPath}`);
    }

    const url = readString(rec.url);
    const savePath = readString(rec.save_path);
    if (url) {
        parts.push(`下载：${url}`);
        if (savePath) parts.push(`保存到：${savePath}`);
    }

    // `args` 仅在没有更具体的 command / code / script_path 时展示：
    // ffmpeg 这类“整个命令就是参数数组”的工具靠它；python / nodejs
    // 的 args 是“传给脚本的参数”，单独展示易被误读为要执行的内容。
    const args = rec.args;
    if (
        Array.isArray(args) &&
        args.length > 0 &&
        !command &&
        !code &&
        !scriptPath
    ) {
        const joined = args
            .filter((x): x is string => typeof x === "string")
            .join(" ")
            .trim();
        if (joined) {
            parts.push(`参数：${truncateMiddle(joined, SUMMARY_MAX_CHARS)}`);
        }
    }

    // `path`（probe_media 等）：与 url 互斥，避免看起来像“下载路径”。
    const path = readString(rec.path);
    if (path && !url) {
        parts.push(`目标路径：${path}`);
    }

    return parts.join("\n");
}

// ── 事件等待 ────────────────────────────────────────────────────

interface EventWaiter {
    promise: Promise<void>;
    cleanup: () => void;
}

/**
 * 注册一次性的 ready / failed / canceled 监听器。
 *
 * - `ready`    → resolve；
 * - `failed`   → reject；
 * - `canceled` → reject；
 * - `cleanup()` 幂等解绑全部监听器。
 */
function createEventWaiter(engineId: string): EventWaiter {
    let cleanup: () => void = () => { };

    const promise = new Promise<void>((resolve, reject) => {
        let settled = false;

        let onReady: (payload: { engineId: string }) => void = () => { };
        let onFailed: (payload: {
            engineId: string;
            message: string;
        }) => void = () => { };
        let onCanceled: (payload: {
            engineId: string;
            reason: string;
        }) => void = () => { };

        function settle(): void {
            if (settled) return;
            settled = true;
            evtbus.off("code-runtime:ready", onReady);
            evtbus.off("code-runtime:failed", onFailed);
            evtbus.off("code-runtime:canceled", onCanceled);
        }

        onReady = (payload) => {
            if (payload.engineId !== engineId) return;
            settle();
            resolve();
        };

        onFailed = (payload) => {
            if (payload.engineId !== engineId) return;
            settle();
            reject(
                new Error(
                    `[${engineId}] 运行时安装 / 验证失败：${payload.message}`,
                ),
            );
        };

        onCanceled = (payload) => {
            if (payload.engineId !== engineId) return;
            settle();
            reject(
                new Error(
                    `[${engineId}] 运行时安装被取消：${payload.reason}`,
                ),
            );
        };

        evtbus.on("code-runtime:ready", onReady);
        evtbus.on("code-runtime:failed", onFailed);
        evtbus.on("code-runtime:canceled", onCanceled);
        cleanup = settle;
    });

    return {
        promise,
        cleanup: () => cleanup(),
    };
}

/**
 * 触发 + 等待一次安装。
 *
 * 关键点：
 *   1. **先订阅事件，再触发 ensure**，避免就绪事件早于订阅；
 *   2. 事件监听器在整个等待期间只注册一次；
 *   3. p-timeout 每 90 秒只做一次“状态兜底检查”，不是安装超时；
 *   4. 超时后若状态仍是 installing / interrupted / undefined，继续等待。
 */
async function triggerAndWaitInstall(engineId: string): Promise<void> {
    const waiter = createEventWaiter(engineId);

    // 不 await：走事件流等待。失败会同时进入事件流；这里 `void` 一个
    // promise，仅用于避免 ESLint 未使用变量。
    void codeRuntimeManager
        .ensureEngine(engineId)
        .catch((error) => {
            // ensureEngine 同步异常（例如 spec 缺失）会在这里出现；
            // 因为失败事件已在 Pipeline / Manager 里发过（大多数情况），
            // 这里再 log 一次避免丢失。
            Logger.warn(
                `[CodeRuntime] ${engineId} ensureEngine 抛出非事件异常：${errorMessage(error)}`,
            );
        });

    try {
        for (; ;) {
            try {
                await pTimeout(waiter.promise, {
                    milliseconds: READY_CHECK_INTERVAL_MS,
                    message:
                        `[${engineId}] 等待运行时就绪超时（${READY_CHECK_INTERVAL_MS}ms），` +
                        `开始检查当前状态。`,
                });
                return;
            } catch (error) {
                if (!isTimeoutError(error)) {
                    // 明确失败 / 取消：直接抛。
                    throw error;
                }

                const state = readState(engineId);

                if (state === "ready") {
                    Logger.log(
                        `[CodeRuntime] ${engineId} 未收到 ready 事件，但状态已 ready；视为就绪。`,
                    );
                    return;
                }

                if (state === "failed" || state === "not_ready") {
                    const detail =
                        codeRuntimeManager.getState(engineId)?.lastError ?? "";
                    throwUnprocessable(
                        `[${engineId}] 运行时安装未成功（状态：${state}）。` +
                        (detail ? ` 详情：${detail}` : ""),
                    );
                }

                // installing / interrupted / undefined：
                // 不把「一次 p-timeout」当成失败。安装可能仍在进行，也可能
                // 刚刚被 ensureEngine 排队（状态尚未写入 installing）。
                // 继续用同一个 waiter 等待事件；下一次 90s 超时后再检查。
                Logger.log(
                    `[CodeRuntime] ${engineId} 等待 ${READY_CHECK_INTERVAL_MS}ms 未收到就绪事件，` +
                    `当前状态：${state ?? "未初始化"}；继续等待。`,
                );
            }
        }
    } finally {
        waiter.cleanup();
    }
}

/**
 * 确保引擎“已启用”，必要时申请权限。
 *
 * 语义（按顺序）：
 *   1. 已启用 → 直接返回，不再申请权限；
 *   2. 未启用 + 有项目 → **先做来源可用性预检**（等同 UI 启用路径的
 *      `assertInstallable`）；预检通过后弹 `config` 权限窗；同意则把
 *      enabled **永久写入**到 unigen 配置（落盘后重启依然生效）；
 *      权限窗里同时展示本次要执行的内容（`purpose` 或 input 摘要）；
 *   3. 未启用 + 无项目 → **抛错**：无法弹权限窗；不允许静默启用。
 *
 * 【为什么无项目时拒绝】
 * --------------------------------------------------------------
 *   历史实现是“跳过权限、直接 set enabled”，这会把用户“我压根没启用
 *   bash”这个事实静默改写为“已启用”，造成权限绕过。现在改为拒绝，
 *   提示用户在 UI 中手动启用，或先打开项目再重试。这尊重用户显式意图。
 *
 * 【关于 packages 场景的无项目约束】
 * --------------------------------------------------------------
 *   本次新增的 `purpose` 参数**不改变**「无项目 → 拒绝」的语义：
 *   - 授权窗需要 UI 上下文（`requirePermission` 内部依赖项目权限策略），
 *     无项目时无法可靠弹出；
 *   - 保守做法是拒绝，让用户看到明确错误；
 *   - 若未来需要「软件设置页（无项目）也能装包」，应在产品层面确认
 *     `requirePermission` 在无项目上下文下的语义，再放开本闸口，而不是
 *     在本次任务里静默放宽。
 *
 * 【为什么权限 reason 优先用 purpose 而非 input.summary】
 * --------------------------------------------------------------
 *   工具调用场景：input 是 AI 的工具入参（command / code / url），
 *   `summarizeInputForPermission` 可以从中挑出"动作"展示给用户；
 *   包管理场景：input 是包管理器的入参（id / spec），展开对用户无意义，
 *   应该用一句用户可读的意图描述（"安装软件包 jq（通过 uv）"）。
 *   两种情况由调用方通过 `purpose` 区分，本函数只负责「二选一」。
 */
async function requestPermissionAndEnable(
    engineId: string,
    input: unknown,
    purpose: string | undefined,
): Promise<void> {
    if (isEngineEnabled(engineId)) return;

    const prj = getRunnerContextWithNull()?.prj;
    if (!prj) {
        throwUnprocessable(
            `内建工具「${engineId}」尚未启用。` +
            `当前未打开项目，无法请求「配置权限」。` +
            `请先打开项目后重试，或在工具设置中手动启用「${engineId}」。`,
        );
    }

    // ── 与 `api/code::setRuntimeEnabled` 等价的启用前置校验 ──
    //
    // 只做"能不能装"的判定（内置归档 / 自定义 archiveUrl / 系统探测），
    // 不写任何状态；判定失败时不弹权限窗，直接给出可读错误。
    // 与 UI 启用路径**必须**保持同一语义——任何新增的"可装性"判定
    // 维度都会自动被这里继承，因为 `assertInstallable` 是单一入口。
    try {
        await codeRuntimeManager.assertInstallable(engineId);
    } catch (error) {
        throwUnprocessable(
            `内建工具「${engineId}」无法在当前环境启用：` +
            errorMessage(error),
        );
    }

    const baseReason =
        `在 unigen 配置中**永久启用**内建工具「${engineId}」` +
        `（首次启用会自动下载并安装对应运行时；启用状态会写入配置文件，` +
        `重启后依然生效，后续工具调用无需再次请求此权限）。`;

    // 拼装 reason 的"本次要做的事"段落：
    //   - 有 purpose：直接用（packages 场景，短句即可）；
    //   - 无 purpose：用 input 摘要（工具调用场景，AI 请求的具体动作）；
    //   - 都无：退回纯 baseReason。
    // 二者**不叠加**——避免权限窗内容过长且语义重复。
    const trimmedPurpose = typeof purpose === "string" ? purpose.trim() : "";
    const detail = trimmedPurpose
        ? trimmedPurpose
        : summarizeInputForPermission(input);
    const reason = detail
        ? `${baseReason}\n\n本次要执行的内容：\n${detail}`
        : baseReason;

    const approved = await requirePermission(
        "config",
        reason,
        {
            title: `AI 请求永久启用内建工具「${engineId}」`,
            extraDetail:
                "此操作会修改 unigen 配置（启用状态会写入配置文件、重启后依然生效）；" +
                "仅影响该工具的启用开关，项目默认权限级别不变。",
        },
    );
    if (!approved) {
        throwUnprocessable(
            `用户拒绝授权启用内建工具「${engineId}」，本次调用不会继续。`,
        );
    }

    // ── 写入 enabled = true ──
    //
    // 与 `api/code::setRuntimeEnabled` 语义完全一致：这是一次**永久的
    // 配置写入**（落盘后重启依然生效），不是"仅本次工具调用的临时启用"。
    // `Pipeline.run` 读取这一位决定是否继续安装。
    //
    // 【必须用 immutable 写法】
    //   千万别写成：
    //     const engines = cfg.engines ?? {};
    //     engines[engineId] = { ...current, enabled: true };
    //     stableConfig().set("codeRuntime", { ...cfg, engines });
    //   因为：
    //     · `engines[X] = ...` 会**先 mutate** `stableConfig().get()` 返回的
    //       内部对象（当实现返回引用而非深拷贝时）；
    //     · 随后 `set({ ...cfg, engines })` 传入的对象与"内部当前值"按值相等；
    //     · 若 `stableConfig().set` 内部有 `deepEqual(current, next) → skip`
    //       的旁路优化，写入会被**跳过落盘**：内存里 enabled = true（本次
    //       工具调用成功），磁盘上 enabled = false；
    //     · renderer 的 `listRuntimes()` 从磁盘（或从 set 后被 sync 的副本）
    //       读到的仍然是 false —— 表现为"授权了但客户端永远是 disable，
    //       重启后依然 disable"。
    //
    //   这里改为构造两份全新对象（`nextEngines` + `{ ...cfg, engines }`），
    //   与 `api/code::setRuntimeEnabled` 的写法保持一致，绕开 mutate 捷径。
    //
    // 【为什么要 `?? { engines: {} }` 兜底 cfg】
    //   `stableConfig().get("codeRuntime")` 在首次运行时（用户从未启用任何
    //   工具）可能返回 undefined；旧写法 `cfg.engines` 会直接抛 TypeError，
    //   造成"权限窗批准了、但根本没写配置"的错觉。兜底后语义清晰：没有
    //   就是空 engines，写一份新的进去。
    const cfg = stableConfig().get("codeRuntime") ?? { engines: {} };
    const engines = cfg.engines ?? {};
    const current = engines[engineId] ?? { enabled: false };
    if (current.enabled) return;

    const nextEngines = {
        ...engines,
        [engineId]: { ...current, enabled: true },
    };
    stableConfig().set("codeRuntime", { ...cfg, engines: nextEngines });

    Logger.log(
        `[CodeRuntime] 已持久化写入配置：engines.${engineId}.enabled = true` +
        `（重启后依然生效；客户端下一次 listRuntimes 将读到 enabled=true）。`,
    );
}

/**
 * 懒检查入口。
 *
 * 调用方（每个内建 tool 的 `execute` 顶部）：
 * ```ts
 * await ensureEngineReadyOrThrow("python", { input });
 * const runtime = await ctx.resolveRuntime();  // 此刻必成功
 * ```
 *
 * packages 调用方（安装 jq 等包时）：
 * ```ts
 * await ensureEngineReadyOrThrow("python", {
 *     purpose: `安装软件包 ${spec.package}（通过 ${spec.manager}）`,
 * });
 * ```
 *
 * 语义：
 *   - 已启用 + 已就绪：`assertReady` 直接成功 → 立即返回（0 额外开销、
 *     不申请权限）；
 *   - 未启用：**不**走快路径；进入慢路径：先 assertInstallable 预检
 *     → 申请权限 → **永久写入** enabled = true → 安装 → 等待；
 *     权限窗口里会展示 `purpose`（若提供）或本 input 派生的内容；
 *     无项目时无法申请权限 → 抛错；
 *   - 已启用 + 未就绪：直接走慢路径安装（内部 `requestPermissionAndEnable`
 *     因 `enabled === true` 走快速 return，不弹窗也不预检）；
 *   - 同引擎并发调用：共享同一个等待 promise（`pending` Map 去重）。
 *
 * 异常：
 *   - 未启用且无项目 → `throwUnprocessable`（拒绝静默启用）；
 *   - 未启用且当前环境装不上 → `throwUnprocessable`（不弹窗）；
 *   - 用户拒绝授权 → `throwUnprocessable`；
 *   - 安装失败 / 取消 / 超时后状态仍为失败 → `throwUnprocessable`；
 *   - 成功 → 正常返回。
 */
export async function ensureEngineReadyOrThrow(
    engineId: string,
    opts: EnsureEngineReadyOptions = {},
): Promise<void> {
    // ① enabled 闸口：
    //    未启用时**绝不**调用 tryFastPath —— `assertReady` 的系统兜底
    //    会在“未启用”时依然探测到系统已安装的 bash/node/... 并写 ready，
    //    这会把用户“未启用就是未启用”的显式意图静默绕过。
    if (isEngineEnabled(engineId) && (await tryFastPath(engineId))) {
        return;
    }

    const existing = pending.get(engineId);
    if (existing) {
        await existing;
        return;
    }

    const promise = (async () => {
        // ② 预检 + 权限 + 永久写配置：已启用则内部直接返回；未启用则
        //    先 `assertInstallable`（与 UI 启用路径一致），再申请权限
        //    （无项目时拒绝），权限窗里展示 `purpose`（若提供）或
        //    input 派生内容，批准后**永久写入** enabled = true。
        //    一旦进入 await，其它并发调用已通过 pending 复用。
        await requestPermissionAndEnable(engineId, opts.input, opts.purpose);

        // ③ 触发安装并等待就绪事件 / 状态。
        await triggerAndWaitInstall(engineId);

        // ④ 安装完成后再 assertReady 一次，把状态回读到位；
        //    若这里仍失败（例如磁盘被外部清理），错误会自然抛出。
        await codeRuntimeManager.assertReady(engineId);
    })();

    pending.set(engineId, promise);
    try {
        await promise;
    } finally {
        // 无论成功失败都清理；下次调用会重新走 `assertReady` 快路径。
        pending.delete(engineId);
    }
}