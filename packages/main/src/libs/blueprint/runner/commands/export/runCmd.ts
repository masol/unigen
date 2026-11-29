// packages/main/src/libs/blueprint/runner/commands/export/runCmd.ts
//
// export 命令主流程：
//   1) 归一化 args（-a 快捷方式 → --dir=agent-system，显式 --dir 优先）；
//   2) 解析 flags（entry/res/cap/metag，默认全 false）；
//   3) 决议源目录（--dir，缺省为 MetaDirname）；
//   4) 决议包名（--type > entry.json.id > UUID；目录名不参与）；
//   5) 构造临时目录 <tmpRoot>/<packageId>/；
//   6) 按 --dir 语义把源内容整理成 pac/ 布局；
//   7) 校验 pac/index.md 存在性（front-matter 的 name/description 允许为空）；
//   8) 缺失 type.json 时截断生成；缺失 entry.json 时按默认生成（type.txt 不再打包）；
//   9) 若 flags 打开，收集 prjdb 内容写入 <packageDir>/{entry,res,capa,metag}/；
//  10) 用 createArchive 压缩 tmpRoot 到 zip，包顶层即 <packageId> 目录。
//
// 进度汇报：
//   - 使用通用 CommandProgressReporter（../progressReporter.ts）；
//   - 新建独立 assistant 消息，不复用 ctx.msgId；
//   - 只使用 message.start / message.delta / message.end，不发送 trace.*；
//   - 只通知不落库：不调用 saveMessage / appendMessageDelta / finishMessage；
//   - 失败以 message.end（meta.isError=true）收尾，异常在 message.end 之后向上抛出。

import { MetaDirname } from '$libs/const.js';
import { createArchive } from '$libs/loader/archive.js';
import { PrjDB } from '$libs/project/controllers/drizzle/index.js';
import { configService } from '$libs/store/index.js';
import { throwUnprocessable } from '$libs/utils/err.js';
import type { IRunnerContext } from '$types/blueprint/context.js';
import type { AgentIdentity } from '$types/shared/chat.js';
import fsExtra from 'fs-extra';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import pMap from 'p-map';
import { CommandProgressReporter } from '../progressReporter.js';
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

/** `-a` 快捷方式指向的源目录，代表标准 agent 创建产物 */
const AGENT_PRESET_DIR = 'agent-system';

/** 导出命令在 message 上的身份 */
const EXPORT_AGENT: AgentIdentity = { id: 'export', name: '导出' };

/** 对外唯一入口 */
export async function runCmd(ctx: IRunnerContext): Promise<string> {
    const reporter = new CommandProgressReporter(ctx, {
        agent: EXPORT_AGENT,
        title: '导出项目类型',
    });
    reporter.start();

    try {
        const targetZip = await doExport(ctx, reporter);
        reporter.success();
        return targetZip;
    } catch (e) {
        // 先通过 message 通道汇报完整内容，再向上抛出；
        // 上层捕获时通常只用于日志记录，UI 侧已完成 message.end。
        reporter.fail(e, '导出失败');
        throw e;
    }
}

/* ─── 参数归一化 ───────────────────────────────────────────────────── */

/**
 * 归一化 export 参数：
 *
 * - `-a` / `--a` 为快捷方式，等价于 `--dir=agent-system`，用于导出标准
 *   agent 创建产物；
 * - 显式 `--dir` 优先于 `-a`，避免快捷方式覆盖用户意图；
 * - 返回新对象，不修改 `ctx.cmd.args`。
 */
function normalizeArgs(rawArgs: Record<string, unknown>): Record<string, unknown> {
    const args: Record<string, unknown> = { ...rawArgs };

    const hasExplicitDir =
        typeof args['dir'] === 'string' &&
        (args['dir'] as string).trim() !== '';
    if (hasExplicitDir) {
        return args;
    }

    // 不同参数解析器可能把 `-a` 落到 args['a'] 或 args['-a']
    const wantsAgent = Boolean(args['a'] ?? args['-a']);
    if (wantsAgent) {
        args['dir'] = AGENT_PRESET_DIR;
    }

    return args;
}

/* ─── 主流程 ────────────────────────────────────────────────────────── */

async function doExport(
    ctx: IRunnerContext,
    reporter: CommandProgressReporter,
): Promise<string> {
    const args = normalizeArgs(ctx.cmd.args ?? {});
    const flags = parseFlags(ctx.cmd);

    const dirArgRaw = args['dir'];
    const isDirectPacSource =
        typeof dirArgRaw === 'string' && dirArgRaw.trim() !== '';
    const sourceDir = resolveSourceDir(ctx, dirArgRaw);

    if (!(await fsExtra.pathExists(sourceDir))) {
        throwUnprocessable(`源目录不存在: ${sourceDir}`);
    }

    // 包名决议前置：仅依赖 sourceDir / entry.json / args，先算好再统一上报。
    // --type 是显式指定的"项目类型名"，优先级最高；目录名（无论默认 meta 还是
    // 用户 --dir 指定的名字）一律不参与决议，缺失可用名字时回落 UUID。
    const typeArgRaw = args['type'];
    const explicitType =
        typeof typeArgRaw === 'string' && typeArgRaw.trim() !== ''
            ? typeArgRaw.trim()
            : undefined;
    const packageId = await resolvePackageId(sourceDir, {
        typeName: explicitType,
    });

    reporter.append(
        [
            '**导出开始**',
            `- 源目录: \`${sourceDir}\``,
            `- 处理模式: ${isDirectPacSource ? '目录内容视作 pac' : '完整项目类型'
            }`,
            `- 包名: \`${packageId}\``,
            `- 附加导出: ${describeFlags(flags) || '无'}`,
            '',
        ].join('\n') + '\n',
    );

    const tmpRoot = await fs.mkdtemp(join(tmpdir(), 'blueprint-export-'));

    try {
        const packageDir = join(tmpRoot, packageId);
        await fsExtra.ensureDir(packageDir);

        if (isDirectPacSource) {
            await copyAsPac(sourceDir, packageDir);
        } else {
            await copyProjectType(sourceDir, packageDir);
        }

        // 校验 pac/index.md（front-matter 的 name / description 允许为空）
        const pacMeta = await readPacIndexMeta(packageDir);

        // 补齐 type.json / entry.json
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