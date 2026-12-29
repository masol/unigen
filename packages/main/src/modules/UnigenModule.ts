// packages/main/src/modules/UnigenModule.ts
// packages/main/src/modules/UnigenModule.ts
import { intereg } from '$libs/blueprint/index.js';
import { ChannelManager } from '$libs/channels/index.js';
import { globalCmd } from '$libs/cmd/index.js';
import { CodeRuntimeManager } from '$libs/coderuntime/manager/index.js';
import { STARTUP_TASK_ID } from '$libs/const.js';
import { CronerManager } from '$libs/croner/index.js';
import { syncMcpCatalogFromDataCenter } from '$libs/mcp/catalog/store.js';
import { McpRoute } from '$libs/mcp/index.js';
import { bootMcpTools } from '$libs/mcp/sync.js';
import { PackageManagerService } from '$libs/packages/service.js';
import { SwiplManager } from '$libs/prolog/manager.js';
import {
    getGlobalEmbeddingService,
    getGlobalRerankService,
    getGlobalSearchDB,
    openGlobalSearch,
} from '$libs/searchsrv/index.js';
import { configService } from '$libs/store/index.js';
import { checkAndUpdateIsChina } from '$libs/store/ip.js';
import { tokenStore } from '$libs/store/tokenstore.js';
import { initGlobalToolDB } from '$libs/tooldb/bootstrap.js';
import { GlobalToolDB } from '$libs/tooldb/globaltooldb.js';
import { syncToolsToSearchDB } from '$libs/tooldb/search-sync.js';
import { setupEvthandle } from '$libs/utils/evthandle/index.js';
import { broadcast } from '$libs/utils/rpcevt.js';
import { themeFile } from '$libs/utils/sys/dir.js';
import { appLife } from '$libs/utils/tapable/applife.js';
import { report, type TaskWarning } from '$libs/utils/task-progress.js';
import { telemetryService } from '$libs/utils/telemetry/telemetry.service.js';
import { createZ3Manager, disposeGlobalZ3 } from '$libs/z3/index.js';
import { nativeTheme } from 'electron';
import Logger from 'electron-log/main.js';
import { ensureDir } from 'fs-extra';
import type { AppModule } from '../AppModule.js';
import { ModuleContext } from '../types/ModuleContext.js';

/** 从任意失败对象中提取人类可读的细节 */
function formatFailure(failure: unknown): string | undefined {
    if (!failure) return undefined;
    if (typeof failure === "string") return failure;
    if (failure instanceof Error) return failure.message;
    if (typeof failure === "object" && "message" in failure) {
        return String((failure as { message: unknown }).message);
    }
    try {
        return JSON.stringify(failure);
    } catch {
        return String(failure);
    }
}

/**
 * 收集 searchsrv 当前的降级状态为增量警告列表。
 *
 * - embedding 降级：向量检索不可用，FTS 仍可工作
 * - rerank 降级：结果未重排
 *
 * 这里只读当前快照，不触发加载；加载失败的实时上报由各 service 的
 * `isEnabled()` 负责。这些警告随后通过一次 `report(...)` 的
 * `warnings` 参数（增量语义）带出去，客户端按 `warning.id` 累积去重。
 */
function collectSearchDegradationWarnings(): TaskWarning[] {
    const out: TaskWarning[] = [];
    const embedSvc = getGlobalEmbeddingService();
    const rerankSvc = getGlobalRerankService();
    const now = Date.now();

    if (embedSvc.degraded) {
        out.push({
            id: "search.embedding.degraded",
            level: "warn",
            code: "search.embedding.degraded",
            message: "向量检索不可用，已自动降级为全文检索。",
            detail: formatFailure(embedSvc.failure),
            timestamp: now,
        });
    }
    if (rerankSvc.degraded) {
        out.push({
            id: "search.rerank.degraded",
            level: "warn",
            code: "search.rerank.degraded",
            message: "重排序不可用，检索结果将不会重排。",
            detail: formatFailure(rerankSvc.failure),
            timestamp: now,
        });
    }
    return out;
}

class UnigenModule implements AppModule {
    async enable({ app }: ModuleContext): Promise<void> {
        const swipl = new SwiplManager({
            // 若你的构建把 worker 放到别处，覆盖这里；否则用默认 `__dirname/swipl.worker.js`
            // resolveWorkerScript: () => path.join(process.resourcesPath, 'swipl.worker.js'),
        });
        const z3 = createZ3Manager(); // 池初始为空，首次 check 才 init()

        appLife.setMcpRoute(new McpRoute())
        appLife.setCoderuntime(new CodeRuntimeManager())
        appLife.setGlobalToolDB(new GlobalToolDB())
        appLife.setSwipl(swipl);
        appLife.beforeQuit.tapPromise('swipl', () => swipl.shutdown());

        appLife.setZ3(z3);
        appLife.beforeQuit.tapPromise('z3', async () => {
            await z3.shutdown();       // manager 级：置 closed，拒绝新请求
            await disposeGlobalZ3();   // 进程级：kill 共享 z3 worker
        });
        // 通道管理器的注册**必须**在 `appLife.channels.init()` 之前完成；
        // 该实例本身是惰性的——`init()` 才会读配置、扫描并启动通道。
        appLife.setChannels(new ChannelManager())
        // croner：构造即完成注册；真正读盘（`croner.init()`）在下方启动编排中执行，
        // 注意 `init()` 只读盘不调度，`start()` 由使用方（UI/启动编排）显式调用。
        const croner = new CronerManager();
        appLife.setCroner(croner);
        setupEvthandle()

        // initGlobalToolDB 内部已做完整容错：
        //   - 单个 builtin 定义无效只 warn 跳过；
        //   - meta 工具注册失败只 warn 跳过；
        //   - 只在 init 成功时才标记 initialized=true，允许上层重试。
        // 这里再挂一层 .catch 作为最后防线：初始化失败不应该拖崩整个
        // 应用的启动链（Promise.all），而是降级为"检索面无工具，但应用可用"，
        // 并且 whenReady() 会走超时分支，不会永久 pending。
        //
        // 关键：为了让 openGlobalSearch() 与 tooldb 初始化能并行，
        // 这里不再等待 tooldbPromise，只在后面用到 whenReady 时统一等。
        const tooldbPromise = initGlobalToolDB().catch((error) => {
            Logger.error(
                `[UnigenModule] globalToolDB 初始化失败，将影响检索面工具可用性：${error instanceof Error ? error.message : String(error)
                }`,
            );
        });

        const initTokenStore = tokenStore().init();
        await app.whenReady();
        appLife.setPackages(new PackageManagerService());
        report(STARTUP_TASK_ID, "app-ready", "应用就绪，正在加载基础组件...", 10);

        intereg.init();
        nativeTheme.themeSource = 'system'

        nativeTheme.on('updated', () => {
            broadcast({
                name: "sys:usedark",
                srcId: -1,
                payload: nativeTheme.shouldUseDarkColorsForSystemIntegratedUI
            })
        })

        // 与 initSearch 不并行的原因，是都要写 tool 表；不确认 LanceDB
        // 对同一张表的并行写入是否安全，因此串行等待。
        // 但 tooldb 的失败已经被上面的 .catch 吞掉，不会拖崩这里。
        report(
            STARTUP_TASK_ID,
            "search-db",
            "正在初始化检索数据库（首次启动需加载向量模型，请稍候）...",
            15,
        );
        await Promise.all([
            ensureDir(themeFile()),
            telemetryService.initialize(configService().get("telemetry")),
            openGlobalSearch(),
            tooldbPromise,
            checkAndUpdateIsChina(),
            appLife.packages.init(),
            // croner：只从 `userData/croner.json` 加载条目到内存，**不启动调度**；
            // 后续 `start()` 由使用方（UI / 启动编排）显式调用。
            // 若配置文件损坏，实现已做容错（返回空列表 + 日志），不会拖崩启动链。
            croner.init(),
        ]);
        configService().oTel = telemetryService;

        //        // 抵达「检索数据库已就绪」这一步；把降级警告合并在本次 report 里发送。
        // warnings 是增量语义：客户端按 warning.id 去重累积，不会重复展示。
        report(
            STARTUP_TASK_ID,
            "search-db",
            "检索数据库已就绪",
            30,
            collectSearchDegradationWarnings(),
        );

        // 阶段 2：依赖上面初始化的组件（尤其依赖 GlobalSearchDB 的 tool 表）。
        // 注意：
        //   - syncToolsToSearchDB / syncSystemKC / syncSystemSkills
        //     / syncMcpCatalogFromDataCenter 都会写 searchsrv 的表，
        //     必须 **串行** 执行，否则 LanceDB 对同一张表的并发写行为
        //     未经验证（此前 syncToolsToSearchDB 与 bootMcpTools 被拆开，
        //     已经是同样的考虑）；
        //   - 若 globalToolDB 初始化失败（#opened=false），
        //     syncToolsToSearchDB 会抛错；这里显式 try/catch 兜底，
        //     保证其它同步步骤继续执行、启动链不断裂。
        report(
            STARTUP_TASK_ID,
            "search-sync",
            "正在同步系统索引与工具注册表...",
            40,
        );
        const searchDb = getGlobalSearchDB();
        try {
            await searchDb.syncSystemKC();
            await searchDb.syncSystemSkills();
            try {
                await syncToolsToSearchDB();
            } catch (error) {
                Logger.error(
                    `[UnigenModule] 同步工具到检索表失败：${error instanceof Error ? error.message : String(error)
                    }`,
                );
            }
            await syncMcpCatalogFromDataCenter();
        } catch (error) {
            Logger.error(
                `[UnigenModule] 检索索引同步阶段出现异常：${error instanceof Error ? error.message : String(error)
                }`,
            );
        }

        // 全局命令池初始化：与检索同步并行（写入用户命令目录，与 searchsrv 的
        // LanceDB 无写竞争）。Cmd 内部已对单目录/单文件错误做兜底。
        await Promise.all([
            globalCmd.init(),
            initTokenStore,
        ]).catch((error) => {
            Logger.error(
                `[UnigenModule] 全局命令池 / token store 初始化失败：${error instanceof Error ? error.message : String(error)
                }`,
            );
        });

        report(
            STARTUP_TASK_ID,
            "search-sync",
            "系统索引、工具注册表与命令索引同步完成",
            55,
        );

        // MCP 配置初始化：每次启动都执行，保证 mcpRoute 持有当前配置；
        // 但 bootMcpTools 只对"持久化缺失 / 新增"的 server 做 discover，
        // 已持久化且未缺失的 server 不会建立连接，保持懒加载。
        // 退出清理由 McpRoute 构造时注册的 appLife.beforeQuit 负责。
        report(STARTUP_TASK_ID, "mcp", "正在初始化 MCP 服务器...", 60);
        try {
            await bootMcpTools(
                appLife.mcpRoute,
                appLife.globalToolDB,
                configService().get("mcpServers") ?? [],
            );
        } catch (error) {
            Logger.error(
                `[UnigenModule] 初始化 MCP 服务器失败：${error instanceof Error ? error.message : String(error)
                }`,
            );
        }
        report(STARTUP_TASK_ID, "mcp", "MCP 服务器已就绪", 85);

        // 代码运行时初始化：
        //   - CodeRuntimeManager 内部通过 `report("code-runtime:<engine>", …)`
        //     直接广播自己的阶段快照；客户端订阅对应 taskId 即可获知进度；
        //   - **不阻塞启动**：运行时安装可能触发大归档下载；
        //   - 默认未启用（codeRuntime.enabled = false），未启用时内部直接返回；
        //   - 状态持久化由 manager 负责；客户端如需权威状态请查
        //     `appLife.coderuntime.getState(engineId)`；
        //   - 调用链安全：manager.init 内部已有完整 try/catch，
        //     此处再挂 `.catch(...)` 作为最后一层防线，
        //     防止任何异常逃逸为 unhandled rejection。
        report(
            STARTUP_TASK_ID,
            "code-runtime",
            "正在调度代码运行时初始化（后台）...",
            88,
        );
        // @TODO：builtin 工具暂未剪枝（syncToolsToSearchDB({prune:true})）。
        // 后续如需清理历史行，可在此处加上 prune 逻辑，或改为在
        // syncToolsToSearchDB 中把未找到的 tool 置为 disabled——
        // 当前出现的默认策略（保留未注册行 + searchTools 命中后按
        // getToolMeta 返回 null 跳过）已经保证不会返回无效工具。
        void appLife.coderuntime.init().catch((error) => {
            Logger.error(
                `[UnigenModule] code-runtime 初始化调度失败：${error instanceof Error ? error.message : String(error)
                }`,
            );
        });
        report(STARTUP_TASK_ID, "code-runtime", "代码运行时初始化已调度", 95);
    }
}

export function unigenModule(...args: ConstructorParameters<typeof UnigenModule>) {
    return new UnigenModule(...args);
}