export interface ContextHeadDto {
  contextId: string
  mindVersion: number
  stateHash: string
  lastHostSeq: number
  cognitiveTick: number
}

export interface IngestObservationDto {
  externalId?: string
  hostSeq?: number
  turn: number
  kind: 'user_message' | 'assistant_message' | 'tool_result' | 'host_event' | string
  toolName?: string
  body: string
}

export interface IngestedObservationItemDto {
  seq: number
  id: string
  refAlias: string
  externalId?: string | null
  deduplicated: boolean
}

export interface IngestReceiptDto {
  contextId: string
  insertedCount: number
  deduplicatedCount: number
  lastHostSeq: number
  items: IngestedObservationItemDto[]
}

export interface HostStateSlotDto {
  name: string
  bodySexpr: string
}

export interface ProjectOptionsDto {
  turn?: number
  tokenBudget?: number
  softTokenLimit?: number
  maintenanceReserveTokens?: number
  inboxLimit?: number
  inboxTokenBudget?: number
  inboxCharBudget?: number
  currentTurnPointerIds?: string[]
  hostSlots?: HostStateSlotDto[]
}

export interface ContextPressureDto {
  level: 'normal' | 'notice' | 'warning' | 'critical' | string
  estimatedTokens: number
  mindTokens: number
  inboxTokens: number
  overheadTokens: number
  softLimit: number
  hardLimit: number
  maintenanceReserve: number
  criticalLimit: number
  remainingTokens: number
  activeFrames: number
  activeObservations: number
  nonResidentObservations: number
  boundedMaintenanceSlice: boolean
}

export interface ContextViewManifestDto {
  contextId: string
  mindVersion: number
  stateHash: string
  residentFrameIds: string[]
  residentObservationIds: string[]
  retiredFrameIds: string[]
  retiredObservationIds: string[]
  activeFrameCount: number
  residentObservationCount: number
  nonResidentObservationCount: number
  totalObservationCount: number
}

export interface ProjectedContextDto {
  renderedSexpr: string
  mindVersion: number
  stateHash: string
  estimatedTokens: number
  pressure: ContextPressureDto
  manifest: ContextViewManifestDto
}

export interface ContextChangeDto {
  operation: string
  target: string
  detail?: string | null
}

export interface TxCommitReceiptDto {
  status: string
  contextId: string
  requestedBaseVersion: number
  newVersion: number
  rebased: boolean
  stateHash: string
  changes: ContextChangeDto[]
  finalizedRetirements: string[]
  receiptSexpr: string
}

export interface RecallRequestDto {
  mode?: 'search' | 'by_id' | 'range' | 'retired_frames' | string
  query?: string
  ids?: string[]
  fromSeq?: number
  toSeq?: number
  limit?: number
  cursor?: string
  includeResident?: boolean
}

export interface RecallHitDto {
  docKind: string
  itemId: string
  refAlias?: string | null
  seq: number
  turn: number
  resident: boolean
  retired: boolean
  score: number
  preview: string
}

export interface RecallPageDto {
  mode: string
  segmenter: string
  hits: RecallHitDto[]
  nextCursor?: string | null
  hasMore: boolean
  truncatedByBudget: boolean
  renderedSexpr: string
}

export interface FrameSummaryDto {
  id: string
  revision: number
  retired: boolean
  retiring: boolean
  protected: boolean
  sources: string[]
  body: string
}

export interface RelationSummaryDto {
  subject: string
  relation: string
  object: string
}

export interface CheckpointSummaryDto {
  id: string
  createdVersion: number
}

export interface ActiveObservationSummaryDto {
  seq: number
  id: string
  refAlias: string
  turn: number
  kind: string
  toolName?: string | null
  bodyTokens: number
  preview: string
  resident: boolean
  createdAt: string
}

export interface ActiveObservationPageDto {
  items: ActiveObservationSummaryDto[]
  hasMore: boolean
  nextBeforeSeq?: number | null
}

export interface ContextInspectionDto {
  contextId: string
  mindVersion: number
  stateHash: string
  lastHostSeq: number
  cognitiveTick: number
  hardTokenLimit?: number | null
  totalObservations: number
  retiredObservations: number
  activeFrames: number
  retiredFrames: number
  retiringFrames: number
  protectedCount: number
  frames: FrameSummaryDto[]
  relations: RelationSummaryDto[]
  checkpoints: CheckpointSummaryDto[]
}

export interface ProtocolClauseDto {
  name: string
  body: string
}

export interface ToolSpecDto {
  name: string
  description: string
  parameterDescription: string
}

export declare class MorphizeEngine {
  static open(dbPath: string): Promise<MorphizeEngine>
  ensureContext(contextId: string): Promise<ContextHeadDto>
  ingestObservations(contextId: string, items: IngestObservationDto[]): Promise<IngestReceiptDto>
  project(contextId: string, options?: ProjectOptionsDto): Promise<ProjectedContextDto>
  previewProjection(contextId: string, options?: ProjectOptionsDto): Promise<ProjectedContextDto>
  evaluatePressure(contextId: string, options?: ProjectOptionsDto): Promise<ContextPressureDto>
  applyContextTx(contextId: string, txSexpr: string): Promise<TxCommitReceiptDto>
  recall(contextId: string, request: RecallRequestDto): Promise<RecallPageDto>
  getHardTokenLimit(contextId: string): Promise<number | null>
  setHardTokenLimit(contextId: string, hardTokenLimit?: number | null): Promise<number | null>
  listActiveObservations(contextId: string, beforeSeq?: number | null, limit?: number | null): Promise<ActiveObservationPageDto>
  inspect(contextId: string): Promise<ContextInspectionDto>
  staticProtocol(extraClauses?: ProtocolClauseDto[]): string
  close(): Promise<void>
}

export declare function staticProtocol(extraClauses?: ProtocolClauseDto[]): string
export declare function contextTxToolSpecJson(): ToolSpecDto
export declare function recallToolSpecJson(): ToolSpecDto
