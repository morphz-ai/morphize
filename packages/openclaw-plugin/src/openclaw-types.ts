export interface AgentContentBlock {
  type: string
  text?: string
  thinking?: string
  id?: string
  name?: string
  arguments?: unknown
  input?: unknown
  [key: string]: unknown
}

export interface AgentMessage {
  role: string
  content: string | readonly AgentContentBlock[]
  id?: string
  toolCallId?: string
  tool_call_id?: string
  toolName?: string
  tool_name?: string
  isError?: boolean
  timestamp?: number | string
  details?: unknown
  __morphizeSnapshot?: boolean
  [key: string]: unknown
}

export interface ContextEngineInfo {
  readonly id: string
  readonly name: string
  readonly version?: string
  readonly ownsCompaction: boolean
  readonly acceptedHostParams?: readonly string[]
}

export interface BootstrapParams {
  sessionId: string
  sessionKey?: string
  sessionFile?: string
}

export interface BootstrapResult {
  bootstrapped: boolean
  importedMessages?: number
  reason?: string
}

export interface IngestParams {
  sessionId: string
  sessionKey?: string
  message: AgentMessage
  isHeartbeat?: boolean
}

export interface IngestResult {
  ingested: boolean
}

export interface IngestBatchParams {
  sessionId: string
  sessionKey?: string
  messages: readonly AgentMessage[]
  isHeartbeat?: boolean
}

export interface IngestBatchResult {
  ingestedCount: number
}

export interface AssembleParams {
  sessionId: string
  sessionKey?: string
  messages: readonly AgentMessage[]
  tokenBudget?: number
  availableTools?: ReadonlySet<string>
  citationsMode?: string
}

export interface AssembleResult {
  messages: AgentMessage[]
  estimatedTokens: number
  systemPromptAddition?: string
}

export interface AfterTurnParams {
  sessionId: string
  sessionKey?: string
  messages: readonly AgentMessage[]
  prePromptMessageCount?: number
  isHeartbeat?: boolean
  tokenBudget?: number
  autoCompactionSummary?: string
}

export interface CompactParams {
  sessionId: string
  sessionKey?: string
  sessionFile?: string
  messages?: readonly AgentMessage[]
  tokenBudget?: number
  force?: boolean
  compactionTarget?: 'budget' | 'threshold' | string
  customInstructions?: string
  currentTokenCount?: number
}

export interface CompactResult {
  ok: boolean
  compacted: boolean
  reason?: string
  result?: {
    summary?: string
    firstKeptEntryId?: string
    tokensBefore: number
    tokensAfter?: number
    details?: unknown
  }
}

export interface ContextEngine {
  readonly info: ContextEngineInfo
  bootstrap?(params: BootstrapParams): Promise<BootstrapResult>
  ingest(params: IngestParams): Promise<IngestResult>
  ingestBatch?(params: IngestBatchParams): Promise<IngestBatchResult>
  assemble(params: AssembleParams): Promise<AssembleResult>
  afterTurn?(params: AfterTurnParams): Promise<void>
  compact(params: CompactParams): Promise<CompactResult>
  dispose?(): Promise<void> | void
}

export interface BeforeToolCallEvent {
  toolName: string
  params: Record<string, unknown>
}

export interface BeforeToolCallContext {
  toolName?: string
  agentId?: string
  sessionId?: string
  sessionKey?: string
  runId?: string
}

export interface BeforeToolCallResult {
  params?: Record<string, unknown>
  block?: boolean
  blockReason?: string
}

export interface OpenClawToolExecutionContext {
  agentId?: string
  sessionId?: string
  sessionKey?: string
  runId?: string
}

export interface OpenClawToolResult {
  content: Array<{ type: 'text'; text: string }>
  details?: unknown
}

export interface OpenClawToolDefinition {
  name: string
  label?: string
  description: string
  parameters: Record<string, unknown>
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
  ): Promise<OpenClawToolResult>
}

export interface OpenClawCommandContext {
  args?: string
  sessionId?: string
  sessionKey?: string
  channel?: string
}

export interface OpenClawCommandResult {
  text: string
}

export interface OpenClawCommandDefinition {
  name: string
  description: string
  acceptsArgs?: boolean
  handler(ctx: OpenClawCommandContext): Promise<OpenClawCommandResult> | OpenClawCommandResult
}

export interface OpenClawPluginLogger {
  debug?(message: string, ...args: unknown[]): void
  info?(message: string, ...args: unknown[]): void
  warn?(message: string, ...args: unknown[]): void
  error?(message: string, ...args: unknown[]): void
}

export interface OpenClawPluginApi {
  readonly id?: string
  readonly name?: string
  readonly pluginConfig?: Record<string, unknown>
  readonly registrationMode?: string
  readonly runtime?: {
    readonly registrationMode?: string
    readonly [key: string]: unknown
  }
  readonly logger?: OpenClawPluginLogger
  registerContextEngine(
    id: string,
    factory: (ctx?: unknown) => ContextEngine | Promise<ContextEngine>,
  ): void
  registerTool(
    tool: OpenClawToolDefinition | ((ctx: OpenClawToolExecutionContext) => OpenClawToolDefinition | null | undefined),
    options?: { name?: string; names?: string[]; optional?: boolean },
  ): void
  registerCommand(command: OpenClawCommandDefinition): void
  on(
    hookName: string,
    handler: (event: any, ctx: any) => any,
    options?: { priority?: number },
  ): void
}

export interface OpenClawPluginDefinition {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly kind?: 'context-engine' | string
  readonly configSchema?: {
    parse(value: unknown): unknown
  }
  register(api: OpenClawPluginApi): void
}
