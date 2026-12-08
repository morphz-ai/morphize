export type PressureLevel = 'normal' | 'notice' | 'warning' | 'critical' | string

export interface ContextPressureDto {
  level: PressureLevel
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

export interface MemoryBudgetInfo {
  effectiveHardLimit: number
  physicalPromptLimit: number
  contextWindow: number
  sessionHardTokenLimit: number | null
  configuredTokenBudget: number | null
}

export interface MemoryStateResponse {
  sessionId: string
  inspection: ContextInspectionDto
  pressure: ContextPressureDto
  budget: MemoryBudgetInfo
  activeObservations: ActiveObservationPageDto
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

export interface ContextPreviewResponse {
  sessionId: string
  renderedSexpr: string
  mindVersion: number
  stateHash: string
  estimatedTokens: number
  pressure: ContextPressureDto
  manifest: ContextViewManifestDto
}

export interface RecallQueryParams {
  mode: 'search' | 'by_id' | 'range' | 'retired_frames'
  query?: string
  ids?: string[]
  fromSeq?: number
  toSeq?: number
  limit?: number
  cursor?: string
  includeResident?: boolean
}

export interface HardLimitPreset {
  label: string
  value: number | null
}

export const MIN_HARD_LIMIT = 2048
export const MAX_HARD_LIMIT = 2_000_000

export const HARD_LIMIT_PRESETS: readonly HardLimitPreset[] = [
  { label: '32K', value: 32_000 },
  { label: '64K', value: 64_000 },
  { label: '128K', value: 128_000 },
  { label: '256K', value: 256_000 },
  { label: '512K', value: 512_000 },
  { label: 'Auto', value: null },
]

export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '0'
  return Math.round(tokens).toLocaleString('en-US')
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return tokens % 1_000_000 === 0 ? `${m}M` : `${m.toFixed(1)}M`
  }
  if (tokens >= 1_000) {
    return tokens % 1_000 === 0 ? `${tokens / 1_000}K` : `${(tokens / 1_000).toFixed(1)}K`
  }
  return String(Math.round(tokens))
}

export function formatSourceRef(source: string): string {
  const trimmed = source.trim()
  if (/^obs-(\d+)$/i.test(trimmed)) {
    return trimmed.replace(/^obs-/i, '@e')
  }
  return trimmed
}

export function pressureTone(level: PressureLevel): 'normal' | 'warn' | 'critical' {
  if (level === 'critical') return 'critical'
  if (level === 'warning' || level === 'notice') return 'warn'
  return 'normal'
}

export function pressureLabel(level: PressureLevel): string {
  switch (level) {
    case 'critical':
      return '临界整理'
    case 'warning':
      return '高负载'
    case 'notice':
      return '软阈值'
    case 'normal':
    default:
      return '正常'
  }
}

export function parseCustomLimitInput(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return null
  let parsed: number
  if (trimmed.endsWith('k')) {
    const num = Number(trimmed.slice(0, -1))
    if (!Number.isFinite(num) || num <= 0) return null
    parsed = Math.round(num * 1_000)
  } else if (trimmed.endsWith('m')) {
    const num = Number(trimmed.slice(0, -1))
    if (!Number.isFinite(num) || num <= 0) return null
    parsed = Math.round(num * 1_000_000)
  } else if (/^\d+$/.test(trimmed)) {
    parsed = Number.parseInt(trimmed, 10)
  } else {
    return null
  }
  if (!Number.isInteger(parsed) || parsed < MIN_HARD_LIMIT || parsed > MAX_HARD_LIMIT) {
    return null
  }
  return parsed
}

export function observationKindLabel(kind: string, toolName?: string | null): string {
  switch (kind) {
    case 'user_message':
      return '用户'
    case 'assistant_message':
      return '助手'
    case 'tool_result':
      return toolName ? `工具 · ${toolName}` : '工具输出'
    case 'host_event':
      return '宿主事件'
    default:
      return kind
  }
}
