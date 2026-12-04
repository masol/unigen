// packages/main/src/libs/cmd/index.ts

/**
 * 命令子系统入口（barrel）。
 *
 * 只重导出与"命令元信息的发现 / 池化"相关的模块：
 *   - loader.ts：命令目录的磁盘扫描 + 单池内存缓存（Cmd 类）
 *   - pool.ts  ：进程级全局命令池单例 + 项目级命令池注册表 + 失效钩子
 *
 * ⚠️ 刻意**不**在此重导出 executor.ts：
 *   executor 依赖 PACFunctor（blueprint/capability/local），而
 *   blueprint/runner 又会经 project/controllers/runner 反向依赖本目录。
 *   若 barrel 携带 executor，则任何 `import { globalCmd } from '$libs/cmd/index.js'`
 *   都会把整条 agent 编译链拉入模块图，显著放大循环引用与启动期初始化的风险面。
 *   需要"查找并执行命令"的代码请直接：
 *       import { runExternalCmd } from '$libs/cmd/executor.js';
 */

export {
    Cmd,
    matchCommand,
    normalizeCmdName,
    type CmdOptions
} from './loader.js';

export {
    dropProjectCmd,
    globalCmd,
    onProjectCmdDrop,
    projectCmd,
    type ProjectCmdDropHook
} from './pool.js';
