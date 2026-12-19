import { testMcpServerConnection } from '$libs/mcp/client.js'
import {
    cancelOAuthFlow,
    pollOAuthFlow,
    startOAuthFlow,
} from '$libs/mcp/oauth-flow.js'
import { listModels } from '$libs/model/list.js'
import { throwCancel } from '$libs/utils/err.js'
import { getBuildinPath } from '$libs/utils/sys/dir.js'

import { getIndexStatusService } from '$libs/searchsrv/index-status.js'
import { appLife } from '$libs/utils/tapable/applife.js'
import { getAllTaskSnapshots, stopTaskProgressCache } from "$libs/utils/task-progress.js"
import { WindowService } from '$libs/utils/window.js'
import { IndexStatusSnapshotSchema } from '$types/shared/api/searchsrv.js'
import { FileFilterPreset } from '$types/shared/api/sys.js'
import {
    mcpConnectionTestResultSchema,
    mcpTestServerConfigSchema,
} from '$types/shared/mcp.js'
import { os } from '@orpc/server'
import type { OpenDialogOptions } from 'electron'
import { dialog, shell } from 'electron'
import { Hook, LogMessage, Transport } from 'electron-log'
import Logger from 'electron-log/main'
import { ensureDir } from 'fs-extra'
import { writeFile } from 'fs/promises'
import pTimeout from 'p-timeout'
import { isAbsolute, join } from 'path'
import { z } from 'zod'
import type { RpcContext } from '../type.js'

// ─── Zod Schemas ─────────────────────────────────────────────
const fileFilterPresetSchema = z.enum(FileFilterPreset)

const customFilterSchema = z.object({
    name: z.string(),
    extensions: z.array(z.string()),
})

/**
 * filters 字段:可以传预置枚举,也可以传自定义 filter 数组,也可以不传(默认 ALL)
 */
const filtersInputSchema = z.union([
    fileFilterPresetSchema,
    z.array(customFilterSchema),
]).optional()

type FiltersInput = z.infer<typeof filtersInputSchema>

const dialogInputBaseSchema = z.object({
    title: z.string().optional(),
    defaultPath: z.string().optional(),
    buttonLabel: z.string().optional(), // Custom label for the confirmation button, when left empty the default label will be used.
    message: z.string().optional(), // Message to display above input boxes.
})

type DialogInputBase = z.infer<typeof dialogInputBaseSchema>

const openFileInputSchema = dialogInputBaseSchema.extend({
    multi: z.boolean().optional(),
    showHiddenFiles: z.boolean().optional(),
    directory: z.boolean().optional(),
    filters: filtersInputSchema,
})

const selectDirectoryInputSchema = dialogInputBaseSchema

const saveFileInputSchema = dialogInputBaseSchema.extend({
    data: z.string(),
    noDialog: z.boolean().optional(),
    defaultName: z.string().optional().default('untitled.json'),
    filters: filtersInputSchema,
})

const saveBinaryFileInputSchema = dialogInputBaseSchema.extend({
    /** base64 编码的数据(不含 data-uri 前缀) */
    base64: z.string(),
    noDialog: z.boolean().optional(),
    defaultName: z.string().optional().default('untitled.bin'),
    filters: filtersInputSchema,
})

const saveResultSchema = z.object({
    success: z.boolean(),
    canceled: z.boolean().optional(),
    filePath: z.string().optional(),
})

// ─── OAuth（授权码 + PKCE 本地 loopback）──────────────────────

const oauthTokenSetSchema = z.object({
    accessToken: z.string(),
    tokenType: z.string().optional(),
    expiresAt: z.number().optional(),
    refreshToken: z.string().optional(),
    scope: z.string().optional(),
})

const oauthStartInputSchema = z.object({
    authorizationEndpoint: z.string().url(),
    tokenEndpoint: z.string().url(),
    clientId: z.string().trim().min(1),
    scopes: z.array(z.string()).optional(),
    resource: z.string().optional(),
    authorizationParams: z.record(z.string(), z.string()).optional(),
})

const oauthStartOutputSchema = z.object({
    sessionId: z.string(),
    authUrl: z.string().url(),
})

const oauthPollInputSchema = z.object({
    sessionId: z.string(),
})

const oauthPollOutputSchema = z.object({
    sessionId: z.string(),
    status: z.enum(['pending', 'success', 'error']),
    tokens: oauthTokenSetSchema.optional(),
    message: z.string().optional(),
})

const oauthCancelInputSchema = z.object({
    sessionId: z.string(),
})

// ─── 工具函数 ─────────────────────────────────────────────────

/** 预置 → Electron FileFilter[] */
function resolveFilters(input?: FiltersInput): Electron.FileFilter[] | undefined {
    if (!input) return undefined
    if (Array.isArray(input)) return input

    const map: Record<FileFilterPreset, Electron.FileFilter[]> = {
        [FileFilterPreset.JSON]: [{ name: 'JSON', extensions: ['json'] }],
        [FileFilterPreset.TEXT]: [{ name: 'Text', extensions: ['txt', 'log', 'md', 'csv', 'xml', 'yaml', 'yml', 'toml', 'ini', 'conf'] }],
        [FileFilterPreset.IMAGE]: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'ico', 'avif'] }],
        [FileFilterPreset.VIDEO]: [{ name: 'Videos', extensions: ['mp4', 'webm', 'mkv', 'avi', 'mov', 'flv', 'wmv', 'm4v'] }],
        [FileFilterPreset.AUDIO]: [{ name: 'Audio', extensions: ['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'wma'] }],
        [FileFilterPreset.MARKDOWN]: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
        [FileFilterPreset.CSV]: [{ name: 'CSV', extensions: ['csv', 'tsv'] }],
        [FileFilterPreset.PDF]: [{ name: 'PDF', extensions: ['pdf'] }],
        [FileFilterPreset.DOC]: [{ name: 'Documents', extensions: ['pdf', 'txt', 'doc', 'docx', 'md', 'rtf', 'odt'] }],
        [FileFilterPreset.ALL]: [{ name: 'All Files', extensions: ['*'] }],
    }
    return map[input] ?? undefined
}

function resolveFiltersOrDefault(input?: FiltersInput): Electron.FileFilter[] {
    return resolveFilters(input) ?? [{ name: 'All Files', extensions: ['*'] }]
}

type DialogOptions = Pick<OpenDialogOptions, 'title' | 'defaultPath' | 'buttonLabel' | 'message'>

function buildDialogOptions(input?: DialogInputBase): DialogOptions {
    const opts: DialogOptions = {}
    if (input?.title !== undefined) {
        opts.title = input.title
    }
    if (input?.buttonLabel !== undefined) {
        opts.buttonLabel = input.buttonLabel
    }
    if (input?.defaultPath !== undefined) {
        opts.defaultPath = input.defaultPath
    }
    if (input?.message !== undefined) {
        opts.message = input.message
    }
    return opts
}

type SavePathInput = DialogInputBase & {
    noDialog?: boolean
    defaultName: string
    filters?: FiltersInput
}

async function selectSavePath(
    context: RpcContext,
    input: SavePathInput,
): Promise<{ canceled: true } | { canceled: false; filePath: string }> {
    if (input.noDialog) {
        return { canceled: false, filePath: input.defaultName }
    }

    const { canceled, filePath } = await WindowService.instance.withModalWindow(context, (parent) => {
        return dialog.showSaveDialog(parent, {
            ...buildDialogOptions(input),
            defaultPath: input.defaultPath ?? input.defaultName,
            filters: resolveFiltersOrDefault(input.filters),
            properties: ['showOverwriteConfirmation'],
        })
    })

    if (canceled || !filePath) {
        return { canceled: true }
    }

    return { canceled: false, filePath }
}

// ─── RPC 接口 ─────────────────────────────────────────────────

/**
 * 打开文件
 * - filters: 可选的文件类型过滤
 */
const openFile = os
    .input(openFileInputSchema)
    .output(z.array(z.string()))
    .handler(async ({ input, context }) => {
        const { filters, multi, showHiddenFiles, directory } = input
        const resolvedFilters = resolveFiltersOrDefault(filters)

        const { canceled, filePaths } = await WindowService.instance.withModalWindow(context, (parent) => {
            const props: NonNullable<OpenDialogOptions['properties']> = []
            if (multi) {
                props.push('multiSelections')
            }
            if (showHiddenFiles) {
                props.push('showHiddenFiles')
            }
            if (directory) {
                props.push('openDirectory')
            } else {
                props.push('openFile')
            }

            return dialog.showOpenDialog(parent, {
                ...buildDialogOptions(input),
                filters: resolvedFilters,
                properties: ['dontAddToRecent', ...props],
            })
        })

        if (canceled) {
            throwCancel("用户取消")
        }

        return filePaths
    })

/**
 * 选择单个目录
 * - defaultPath: 对话框打开时定位到该目录
 * - title:       对话框标题(部分平台生效)
 * 返回 { canceled, path },取消时 path 为 undefined。
 */
const selectDirectory = os
    .input(selectDirectoryInputSchema.optional())
    .output(
        z.object({
            canceled: z.boolean(),
            path: z.string().optional(),
        }),
    )
    .handler(async ({ input, context }) => {
        const { canceled, filePaths } = await WindowService.instance.withModalWindow(context, (parent) => {
            const opt = { ...input };
            if (input?.defaultPath?.startsWith("::")) {
                const builtinName = input.defaultPath.slice(2).trim();
                opt.defaultPath = getBuildinPath(builtinName);
            }
            return dialog.showOpenDialog(parent, {
                ...buildDialogOptions(opt),
                properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
            })
        })

        if (canceled || filePaths.length === 0) {
            return { canceled: true }
        }

        return { canceled: false, path: filePaths[0] }
    })

/**
 * 保存文件
 * - data: 要写入的字符串内容
 * - defaultName: 默认文件名
 * - filters: 可选的文件类型过滤
 */
const saveFile = os
    .input(saveFileInputSchema)
    .output(saveResultSchema)
    .handler(async ({ input, context }) => {
        const { data } = input
        const savePath = await selectSavePath(context as RpcContext, input)

        if (savePath.canceled) {
            return { success: false, canceled: true }
        }

        if (savePath.filePath && data) {
            await writeFile(savePath.filePath, data, 'utf-8')
            return { success: true, canceled: false, filePath: savePath.filePath }
        }
        return { success: false }
    })

/**
 * 保存二进制文件(base64 输入)
 */
const saveBinaryFile = os
    .input(saveBinaryFileInputSchema)
    .output(saveResultSchema)
    .handler(async ({ input, context }) => {
        const { base64 } = input
        const savePath = await selectSavePath(context as RpcContext, input)

        if (savePath.canceled) {
            return { success: false, canceled: true }
        }

        if (savePath.filePath && base64) {
            const buffer = Buffer.from(base64, 'base64')
            await writeFile(savePath.filePath, buffer)
            return { success: true, canceled: false, filePath: savePath.filePath }
        }
        return { success: false }
    })

/**
 * 使用系统默认程序打开外部 URL(浏览器打开网址)
 */
const openExternal = os
    .input(z.object({ url: z.string().url() }))
    .output(z.boolean())
    .handler(async ({ input }) => {
        await shell.openExternal(input.url)
        return true
    })

/**
 * 使用系统默认程序打开本地文件(如用 Finder/Explorer 打开图片、PDF 等)
 */
const OPEN_TIMEOUT_MS = 10_000 // 10秒超时

const openPath = os
    .input(z.object({ path: z.string(), timeout: z.number().optional() }))
    .output(
        z.object({
            success: z.boolean(),
            errorMessage: z.string().optional(),
        }),
    )
    .handler(async ({ input }) => {
        try {
            const errorMessage = await pTimeout(
                shell.openPath(input.path),
                {
                    milliseconds: input.timeout ?? OPEN_TIMEOUT_MS,
                    message: `打开文件超时: ${input.path}`,
                },
            )
            if (errorMessage) {
                Logger.error(`无法使用系统默认应用打开请求的文件:${input.path}, 错误: ${errorMessage}`)
                return { success: false, errorMessage }
            }
            return { success: true }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            Logger.error(`打开文件异常:${input.path}, ${message}`)
            return { success: false, errorMessage: message }
        }
    })


/**
 * 在文件管理器中显示 / 高亮文件
 */
const showItemInFolder = os
    .input(z.object({ path: z.union([z.string(), z.array(z.string())]) }))
    .output(z.boolean())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext

        // 先归一为数组
        const parts = Array.isArray(input.path) ? [...input.path] : [input.path]

        // 判空
        if (parts.length === 0 || !parts[0]) {
            Logger.warn(`showItemInFolder路径为空: ${JSON.stringify(input.path)}`)
            return false
        }

        // 第一项以 "::" 开头则替换为内置路径（传入去掉 "::" 后的内容）
        if (parts[0].startsWith('::')) {
            const builtinPath = getBuildinPath(parts[0].slice(2))
            if (!builtinPath) {
                Logger.warn(`内置路径为空，无法解析: ${parts[0]}`)
                return false
            }
            parts[0] = builtinPath
        }

        // 替换后继续拼接
        const itemPath = parts.length === 1 ? parts[0] : join(...parts)
        const fullPath = isAbsolute(itemPath) ? itemPath : ctx.project.getPath(itemPath)

        shell.showItemInFolder(fullPath)
        Logger.info(`使用系统资源管理器显示文件(目录):${fullPath}`)
        return true
    })

/**
 * 测试 MCP server 连接。
 * 只创建临时连接并立即关闭，不修改任何 server 配置或连接池状态。
 */
const testMcpConnection = os
    .input(mcpTestServerConfigSchema)
    .output(mcpConnectionTestResultSchema)
    .handler(async ({ input }) => {
        return await testMcpServerConnection(input)
    })

const listmodel = os
    .input(z.object({ baseURL: z.string(), apiKey: z.string() }))
    .output(z.array(z.record(z.string(), z.any())))
    .handler(async ({ input }) => {
        return await listModels(input.baseURL, input.apiKey)
    })

const version = os
    .input(z.void())
    .output(z.string())
    .handler(async () => {
        return __APP_VERSION__
    })

const getPath = os
    .input(z.object({ name: z.string(), sub: z.array(z.string()).optional(), create: z.boolean().optional() }))
    .output(z.string())
    .handler(async ({ input }) => {
        const basePath = getBuildinPath(input.name, ...(input.sub ?? []));
        if (basePath && input.create) {
            await ensureDir(basePath)
        }
        return basePath
    })

const streamLogs = os
    .input(z.object({}).optional())
    .handler(async function* ({ context, signal }) {
        // @ts-expect-error 不改进类型了。
        const externalSignal: AbortSignal | undefined = signal ?? context?.signal

        const queue: LogMessage[] = []
        let notifyWaiting: (() => void) | null = null

        const logHook: Hook = (message: LogMessage, transport?: Transport, transportName?: string) => {
            if (transportName === 'file') {
                queue.push(message)
                if (notifyWaiting) {
                    notifyWaiting()
                    notifyWaiting = null
                }
            }
            return message
        }
        Logger.hooks.push(logHook)

        const cleanup = () => {
            const idx = Logger.hooks.indexOf(logHook)
            if (idx !== -1) Logger.hooks.splice(idx, 1)
            if (notifyWaiting) {
                notifyWaiting()
                notifyWaiting = null
            }
        }

        const onAbort = () => cleanup()
        if (externalSignal?.aborted) return cleanup()
        externalSignal?.addEventListener('abort', onAbort)

        try {
            while (!externalSignal?.aborted) {
                if (queue.length > 0) {
                    yield queue.shift()!
                } else {
                    await new Promise<void>((resolve) => {
                        notifyWaiting = resolve
                    })
                }
            }
        } finally {
            cleanup()
            externalSignal?.removeEventListener('abort', onAbort)
            Logger.debug("logstream terminate successfully.", externalSignal)
        }
    })

const bootstrapped = os
    .input(z.void())
    .output(z.boolean())
    .handler(async () => {
        await appLife.bootstrapped.promise
        return true;
    })


const getAllTS = os
    .input(z.void())
    .output(z.array(
        z.looseRecord(z.string(), z.any())
    ))
    .handler(async () => {
        const result = getAllTaskSnapshots()
        stopTaskProgressCache();
        return result
    })


const idxStatus = os
    .input(z.void())
    .output(IndexStatusSnapshotSchema)
    .handler(async () => {
        return getIndexStatusService().getStatus();
    })

// ─── OAuth（授权码 + PKCE 本地 loopback）──────────────────────

/**
 * 启动一次 OAuth 授权码 + PKCE 流程。
 *
 * 主进程会起一个 127.0.0.1 的 loopback server；返回值包含：
 *   - `sessionId`：后续用于 poll/cancel；
 *   - `authUrl`  ：要打开的浏览器地址（renderer 用 `openExternal`）。
 *
 * 说明：本 API **不**负责打开浏览器，renderer 拿到 authUrl 后自行
 * 调用 `system.openExternal`。
 */
const oauthStart = os
    .input(oauthStartInputSchema)
    .output(oauthStartOutputSchema)
    .handler(async ({ input }) => {
        return await startOAuthFlow({
            authorizationEndpoint: input.authorizationEndpoint,
            tokenEndpoint: input.tokenEndpoint,
            clientId: input.clientId,
            ...(input.scopes && input.scopes.length > 0 ? { scopes: input.scopes } : {}),
            ...(input.resource ? { resource: input.resource } : {}),
            ...(input.authorizationParams
                ? { authorizationParams: input.authorizationParams }
                : {}),
        })
    })

/**
 * 轮询某次 OAuth 流程的当前状态。
 *
 *   - `pending`：授权尚未完成；
 *   - `success`：已拿到 tokens（含在 `tokens`）；
 *   - `error`  ：授权失败 / 超时 / 会话不存在（`message` 说明原因）。
 */
const oauthPoll = os
    .input(oauthPollInputSchema)
    .output(oauthPollOutputSchema)
    .handler(async ({ input }) => {
        return pollOAuthFlow(input.sessionId)
    })

/**
 * 主动取消某次 OAuth 流程（用户关闭对话框时调用）。
 */
const oauthCancel = os
    .input(oauthCancelInputSchema)
    .output(z.boolean())
    .handler(async ({ input }) => {
        await cancelOAuthFlow(input.sessionId)
        return true
    })

export default {
    openFile,
    selectDirectory,
    saveFile,
    saveBinaryFile,
    openExternal,
    openPath,
    showItemInFolder,
    testMcpConnection,
    listmodel,
    getPath,
    streamLogs,
    version,
    // 下面两个api只用于初始化阶段，是否应该移动到startup中？
    bootstrapped,
    getAllTS, // 获取全部任务缓冲，并停用缓存。
    idxStatus, // 获取当前searchsrv的索引状态。
    // OAuth 授权码 + PKCE 流程
    oauthStart,
    oauthPoll,
    oauthCancel,
}