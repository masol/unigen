// packages/main/src/libs/blueprint/runner/commands/export/runCmd.ts
//
// export 命令主流程：
//   1) 解析 flags（entry/res/cap/metag，默认全 false）；
//   2) 决议源目录（--dir，缺省为 MetaDirname）；
//   3) 构造临时目录 <tmpRoot>/<packageId>/；
//   4) 按 --dir 语义把源内容整理成 pac/ 布局；
//   5) 校验 pac/index.md 存在性（front-matter 的 name/description 允许为空）；
//   6) 缺失 type.json / type.txt 时截断生成；缺失 entry.json 时按默认生成；
//   7) 若 flags 打开，收集 prjdb 内容写入 <packageDir>/{entry,res,capa,metag}/；
//   8) 用 createArchive 压缩 tmpRoot 到 zip，包顶层即 <packageId> 目录。
//
// IPC 汇报（遵循 types/shared/chat-stream-protocol.md）：
//   message.start → trace.start → message.delta* / trace.detail.delta* → trace.end → message.end
//   成功：trace.end(success) → message.end(meta.isError=false)
//   失败：message.delta("导出失败…") → trace.end(error) → message.end(meta.isError=true)
//   之后才向调用方抛出，用于上层记录日志；UI 已在 message 完整看到过程。

import { MetaDirname } from '$libs/const.js';
import { createArchive } from '$libs/loader/archive.js';
import { PrjDB } from '$libs/project/controllers/drizzle/index.js';
import { configService } from '$libs/store/index.js';
import { throwUnprocessable } from '$libs/utils/err.js';
import { IRunnerContext } from '$types/blueprint/context.js';
import type {
    AgentIdentity,
    ChatStreamEvent,
    TraceNode,
} from '$types/shared/chat.js';
import fsExtra from 'fs-extra';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import pMap from 'p-map';
import { collectJobs } from './collect.js';
import { parseFlags } from './flags.js';
import {
    copyAsPac,
    copyProjectType,
    ensureMetaFiles,
    noopEnrich,
    readPacIndexMeta,
    resolvePackageId,
} from './project-type.js';
import type { ExportFlags } from './types.js';
import { runJob } from './write.js';

const DEFAULT_TARGET_NAME = 'project_type.zip';

/** 导出命令在 trace/message 上的身份 */
const EXPORT_AGENT: AgentIdentity = { id: 'export', name: '导出' };

/** 对外唯一入口 */
export async function runCmd(ctx: IRunnerContext): Promise<string> {
    const reporter = new ExportReporter(ctx, '导出项目类型');
    reporter.start();

    try {
        const targetZip = await doExport(ctx, reporter);
        reporter.success();
        return targetZip;
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // 先通过 message + trace 体系汇报完整内容，再向上抛出；
        // 上层捕获时通常只用于日志记录，UI 侧已阅完整过程。
        reporter.fail(msg);
        throw e;
    }
}

/* ─── IPC 上报器 ────────────────────────────────────────────────────── */

type StepNode = Extract<TraceNode, { kind: 'step' }>;

class ExportReporter {
    private readonly ctx: IRunnerContext;
    private readonly messageId: string;
    private readonly nodeId: string;
    private readonly startedAt: number;
    /** 本 message 完整累积正文，用于 message.end 一次性下发 */
    private body = '';

    constructor(ctx: IRunnerContext, private readonly title: string) {
        this.ctx = ctx;
        this.messageId = ctx.msgId;
        this.nodeId = randomUUID();
        this.startedAt = Date.now();
    }

    /** 启动：message.start → trace.start */
    start(): void {
        this.report({
            type: 'message.start',
            messageId: this.messageId,
            sessionId: this.ctx.sessId,
            timestamp: this.startedAt,
            agent: EXPORT_AGENT,
        });

        const node: StepNode = {
            id: this.nodeId,
            kind: 'step',
            status: 'running',
            title: this.title,
            startedAt: this.startedAt,
            streaming: true,
        };
        this.report({
            type: 'trace.start',
            messageId: this.messageId,
            node,
        });
    }

    /** 追加正文到 message 与 trace.detail（同步双写，保持两端内容一致） */
    append(text: string): void {
        if (!text) return;
        this.body += text;
        this.report({
            type: 'message.delta',
            messageId: this.messageId,
            delta: text,
        });
        this.report({
            type: 'trace.detail.delta',
            messageId: this.messageId,
            nodeId: this.nodeId,
            delta: text,
        });
    }

    /** 成功：trace.end(success) → message.end(isError=false) */
    success(): void {
        const finishedAt = Date.now();
        this.report({
            type: 'trace.end',
            messageId: this.messageId,
            nodeId: this.nodeId,
            patch: { status: 'success', finishedAt },
        });
        this.report({
            type: 'message.end',
            messageId: this.messageId,
            content: this.body,
            meta: { isError: false },
        });
    }

    /** 失败：追加完整错误并结束；不抛错，让调用方决定是否继续向上抛 */
    fail(errorMessage: string): void {
        const finishedAt = Date.now();
        const tail =
            `\n\n**导出失败**\n\n` +
            `${errorMessage.trim()}\n`;

        // 先把错误信息补进 message.delta，保证客户端最终内容完整
        this.body += tail;
        this.report({
            type: 'message.delta',
            messageId: this.messageId,
            delta: tail,
        });

        // 再关 trace（message.end 之后不允许再发 trace 事件）
        this.report({
            type: 'trace.end',
            messageId: this.messageId,
            nodeId: this.nodeId,
            patch: { status: 'error', finishedAt },
        });

        // 最后以带 isError 的 message.end 关闭 message
        this.report({
            type: 'message.end',
            messageId: this.messageId,
            content: this.body,
            meta: { isError: true, error: errorMessage },
        });
    }

    private report(evt: ChatStreamEvent): void {
        try {
            this.ctx.report(evt);
        } catch (e) {
            // 上报链自身出错不能影响命令结果
            this.ctx.warn('export 事件上报失败:', e);
        }
    }
}

/* ─── 主流程 ────────────────────────────────────────────────────────── */

async function doExport(
    ctx: IRunnerContext,
    reporter: ExportReporter,
): Promise<string> {
    const args = ctx.cmd.args ?? {};
    const flags = parseFlags(ctx.cmd);

    const dirArgRaw = args['dir'];
    const isDirectPacSource =
        typeof dirArgRaw === 'string' && dirArgRaw.trim() !== '';
    const sourceDir = resolveSourceDir(ctx, dirArgRaw);

    if (!(await fsExtra.pathExists(sourceDir))) {
        throwUnprocessable(`源目录不存在: ${sourceDir}`);
    }

    reporter.append(
        [
            '**导出开始**',
            `- 源目录: \`${sourceDir}\``,
            `- 处理模式: ${isDirectPacSource ? '目录内容视作 pac' : '完整项目类型'
            }`,
            `- 附加导出: ${describeFlags(flags) || '无'}`,
            '',
        ].join('\n') + '\n',
    );

    const tmpRoot = await fs.mkdtemp(join(tmpdir(), 'blueprint-export-'));

    try {
        const packageId = await resolvePackageId(sourceDir);
        const packageDir = join(tmpRoot, packageId);
        await fsExtra.ensureDir(packageDir);

        if (isDirectPacSource) {
            await copyAsPac(sourceDir, packageDir);
        } else {
            await copyProjectType(sourceDir, packageDir);
        }

        // 校验 pac/index.md（front-matter 的 name / description 允许为空）
        const pacMeta = await readPacIndexMeta(packageDir);

        // 补齐 type.json / type.txt / entry.json
        const resolved = await ensureMetaFiles(
            packageDir,
            packageId,
            pacMeta,
            ctx,
            noopEnrich,
        );
        reporter.append(
            `- 元信息: title=\`${resolved.title}\`, icon=\`${resolved.icon}\`\n`,
        );

        // prjdb 内容（按 flags 打开）
        if (flags.entry || flags.res || flags.cap || flags.metag) {
            const written = await exportProjectDb(ctx, packageDir, flags);
            reporter.append(`- prjdb 条目: ${written}\n`);
        } else {
            reporter.append(
                `- prjdb 条目: 0（未指定 --entry / --res / --cap / --metag）\n`,
            );
        }

        // 压缩到 zip
        const targetZip = await resolveTargetZip(ctx, args['target']);
        await fsExtra.ensureDir(dirname(targetZip));
        if (await fsExtra.pathExists(targetZip)) {
            await fsExtra.remove(targetZip);
        }

        reporter.append(`- 压缩至: \`${targetZip}\`\n`);

        const created = await createArchive({
            outputPath: targetZip,
            sourcePath: tmpRoot,
            signal: ctx.signal,
        });

        reporter.append(
            `\n**导出完成**: 共 ${created.entryCount} 个条目 → \`${targetZip}\`\n`,
        );

        return targetZip;
    } finally {
        await fs
            .rm(tmpRoot, { recursive: true, force: true })
            .catch(() => undefined);
    }
}

/* ─── 源目录 / 目标路径 ─────────────────────────────────────────────── */

function resolveSourceDir(ctx: IRunnerContext, dirArg: unknown): string {
    if (typeof dirArg === 'string' && dirArg.trim() !== '') {
        return resolve(ctx.prj.path, dirArg.trim());
    }
    return resolve(ctx.prj.path, MetaDirname);
}

async function resolveTargetZip(
    ctx: IRunnerContext,
    targetArg: unknown,
): Promise<string> {
    if (typeof targetArg === 'string' && targetArg.trim() !== '') {
        const resolved = resolve(ctx.prj.path, targetArg.trim());
        try {
            const stat = await fs.stat(resolved);
            if (stat.isDirectory()) {
                return join(resolved, DEFAULT_TARGET_NAME);
            }
            return resolved;
        } catch {
            // 路径不存在：以 .zip 结尾视为完整文件路径，否则视为目录
            if (resolved.toLowerCase().endsWith('.zip')) {
                return resolved;
            }
            return join(resolved, DEFAULT_TARGET_NAME);
        }
    }
    return join(ctx.prj.path, DEFAULT_TARGET_NAME);
}

/* ─── prjdb 内容导出 ───────────────────────────────────────────────── */

async function exportProjectDb(
    ctx: IRunnerContext,
    packageDir: string,
    flags: ExportFlags,
): Promise<number> {
    const prjdb = PrjDB.ensure(ctx.prj);
    const jobs = collectJobs(prjdb, packageDir, flags);

    if (jobs.length === 0) {
        return 0;
    }

    const errors: string[] = [];
    const results = await pMap(
        jobs,
        async (job) => {
            try {
                return await runJob(job);
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                errors.push(`- \`${job.filePath}\`: ${msg}`);
                return null;
            }
        },
        {
            concurrency: configService().get('concurrency'),
            stopOnError: false,
        },
    );

    if (errors.length > 0) {
        throwUnprocessable(
            `导出 prjdb 失败 ${errors.length} 项：\n${errors.join('\n')}`,
        );
    }

    return results.filter(Boolean).length;
}

function describeFlags(flags: ExportFlags): string {
    const parts: string[] = [];
    if (flags.entry) parts.push('entry');
    if (flags.res) parts.push('res');
    if (flags.cap) parts.push('cap');
    if (flags.metag) parts.push('metag');
    return parts.join(', ');
}