// Project的KvStore的有效keys.

export const ProjectDbKeys = {
    version: "create-version",
    embedingModelName: 'vecModelName',
    embedingSize: 'embdingSize',
    embedingFrom: 'embeding_from',
    depplugins: "dep", //任务依赖的插件数组
    entry_capa: "entry_capa", // 入口的capability.(主任务默认执行的capability)
    entry_common: "entry_common", // 执行命令时，如果未指定命令，这是默认入口，执行意图识别+命令路由。
    //entry_commandstr // 动态拼接的command_str
    imported: "imported", // 指示任务是否已导入了初始知识库。
    projectType: "project-type", // 指示任务类型。
    chat_settings: "chat_settings", // 保存客户端为此项目设置的agent setting,如果不为空，是一个Partial<ResolvedSettings>对象。
    sessionId: "sessionId", // 指示当前打开的sessionId。可以为空，此时新建。
    approval: "approval", // 自动批准策略。

    /**
     * Prolog 同步状态键（instance 级）。
     *
     * 记录某个 prolog instance 在三个存储之间的同步进度：
     *   - SQLite（真相源，prolog_clauses / prolog_instances）
     *   - LanceDB（查询层：向量 + FTS，见 searchsrv/tables/prolog-table.ts）
     *   - main.pl（Prolog 可读快照，由 instance.flush() 从 clause 池构建）
     *
     * 值的形态是 `PrologSyncState` 结构化 JSON：
     * `{ sqliteRev, lanceRev, plRev, dirty, lastSyncedAt }`。
     *
     * 写入方（三处，各管一段生命周期）：
     *   - `PrologStore.#markDirty`：SQLite 每次写入后刷新 sqliteRev 并置
     *     dirty=true（**只动 kv**，不触发 LanceDB / embedding）；
     *   - `PrologSyncService`：LanceDB 同步成功后清 dirty、记录 lanceRev /
     *     lastSyncedAt（带"同步期间是否并发写入"的竞态保护）；
     *   - `PrologStore.markPlSynced`：instance.flush 写盘后记录 plRev。
     *
     * 可用 `prjDB.getByGlob('prolog:sync:*')` 枚举所有 instance 的同步状态。
     */
    prologSyncState: (instanceId: string) => `prolog:sync:${instanceId}`,

    // selectedTools:"selected_tools", // 指示当前用户选择的tool。服务器端不适用，由客户端维护。
    // selectedSkills:"selected_skills", // 指示当前用户选择的skill. 服务器端不适用，由客户端维护。

    // extract_json_prompt: "_extract_json",

    /// 下面是video插件定义的keys，先写这里了，应该移入video plugin.
    // scripts: "script",
    // synopsis: "synopsis",
    // character_specifications: 'character_specifications',
    // book_name: 'book_name',
    // requirements: 'requirements',
    // spec settings.
    // aspectRatio: "aspect-ratio",
    // resolution: "resolution",
    // frameRate: "frame-rate",
    // duration: "duration",
    // pace: "pace",
    // language: "language",
    // audience: "audience",
    // style: "style",
    // ScriptbyId: (id: string) => `script_${id}`
} as const;