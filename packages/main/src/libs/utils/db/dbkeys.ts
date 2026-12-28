// Project的KvStore的有效keys.

export const ProjectDbKeys = {
    version: "create-version",
    embedingModelName: 'vecModelName',
    embedingSize: 'embdingSize',
    embedingFrom: 'embeding_from',
    depplugins: "dep", //任务依赖的插件数组
    entry_capa: "entry_capa", // 入口的capability.(主任务默认执行的capability)
    entry_common: "entry_common", // 执行命令时，如果未指定命令，这是默认入口，执行意图识别+命令路由。
    imported: "imported", // 指示任务是否已导入了初始知识库。
    projectType: "project-type", // 指示任务类型。
    chat_settings: "chat_settings", // 保存客户端为此项目设置的agent setting,如果不为空，是一个Partial<ResolvedSettings>对象。
    sessionId: "sessionId", // 指示当前打开的sessionId。可以为空，此时新建。
    approval: "approval", // 自动批准策略。
} as const;