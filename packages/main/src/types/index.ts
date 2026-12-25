// 这里导出的类型，目的是与renderer共享类型的--只能是type导出--默认的shared子目录为与renderer共享的类型定义。
export type { AppConfig, FtsTokenizer, MarkdownFontFamily, ModelNotFound, TitleMethod } from './appconfig.js'
export type { CacheItem, IdentifiedItem } from './blueprint/blackboard/array.js'
export type { JsonValue, PacFrontMatter, PacToolConfig } from "./blueprint/frontmatter.js"
export type { ReasoningLevel } from './blueprint/settings.js'
export type { RunState } from './blueprint/state.js'
export type {
    BuiltinTool, ToolSearchItem,
    ToolSearchOutput
} from './shared/api/agent.js'
export type { ChatCommand, ChatCommandBase, CmdScope, GetCmdsInput, GetCmdsOutput } from './shared/api/cmds.js'
export type {
    CronerCronField,
    CronerCronPattern, CronerEntry, CronerEntryInput, CronerSchedule
} from './shared/api/croner.js'
export type { NormalResponse, QueryMsgQueueItem, QueryMsgQueuePayload, QueryMsgQueueResponse, RpcCallOptions, RpcRequest, SendMessagePayload, SendMessageResponse, SendMessageStatus } from './shared/api/crpc.js'
export type { AppClient, NotifyContract } from './shared/api/index.js'
export type { KbCollection, KbCollectionInput, KbDoc, KbDocStatus, KnowledgeBaseSearchItem } from './shared/api/kb.js'
export type { BlueprintKind } from './shared/api/list.js'
export type { PacFileDocument, PacNode } from './shared/api/pac.js'
export type { RecentProject } from './shared/api/recents.js'
export type { RunnerParam } from './shared/api/runner.js'
export type { IndexActivity, IndexActivityPhase, IndexStatusSnapshot } from "./shared/api/searchsrv.js"
export type { SkillSearchItem } from './shared/api/skill.js'
export type { FileFilterPreset } from './shared/api/sys.js'
export type { ChannelConfig, ChannelErrorEvent, ChannelLoginEvent, ChannelLoginMethod, ChannelQrEvent, ChannelRuntimeInfo, ChannelStatusKind, ChannelType } from "./shared/channels.js"
export type * from './shared/chat.js'
export type { McpConnectionTestResult, McpProcessBroadcastPayload, McpProcessPoolStats, McpPromptInfo, McpResourceInfo, McpServerConfig, McpServiceBroadcastPayload, McpServiceStats, McpToolInfo, McpTransport } from './shared/mcp.js'
export type { Model, ModelOption, ModelTags, Provider, ProviderProtocol } from './shared/model.js'
export type { Facets, GDagJSON, GuardKind, NodeKindT, NodeStatus, PNode, RegArtifact, RiskLevel, SizeEstimateT, TriState } from './shared/plan/nodes.js'
export type { ModuleSource, PluginInfo, PluginScope, PluginStatus } from './shared/plugin.js'
export type { WindowEventPayload, WindowEventType } from './shared/rpcevt.js'
export type { TaskSnapshot, TaskStatus, TaskWarning } from "./shared/task-progress.js"
export type * from './shared/template/index.js'

export type { InterjectPayload } from './shared/api/interject.js'

export type {
    AskSecretAcceptedResult,
    AskSecretClarifyMode,
    AskSecretClarifyPayload,
    AskSecretClarifyVersion,
    AskSecretDialogResult,
    AskSecretDialogResultAccepted,
    AskSecretDialogResultForbidden, AskSecretError, AskSecretOptions,
    AskSecretResult,
    OAuthTokenSet,
    SecretField,
    SecretFieldKind,
    SecretLink, SecretOAuthRequest
} from "./shared/env/ask-secret.js"

