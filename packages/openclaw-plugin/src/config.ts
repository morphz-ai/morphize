import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ProjectOptionsDto } from '@morphize/core'

export const MIN_HARD_LIMIT = 2_048
export const MAX_HARD_LIMIT = 2_000_000
export const DEFAULT_TOKEN_BUDGET = 128_000

export interface MorphizeOpenClawConfig {
  dbPath: string
  tokenBudget?: number
  softTokenLimit?: number
  maintenanceReserveTokens?: number
  inboxLimit: number
  inboxTokenBudget?: number
  inboxCharBudget?: number
  maxMaintenanceTxPerTurn: number
  skipHeartbeat: boolean
  includeCurrentTurnMessages: boolean
}

function readOptionalInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined
  }
  const intVal = Math.floor(value)
  if (intVal < min || intVal > max) {
    return undefined
  }
  return intVal
}

export function resolveDbPath(
  configured?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return configured.trim()
  }
  const envDb = env.MORPHIZE_DB_PATH?.trim()
  if (envDb && envDb.length > 0) {
    return envDb
  }
  const stateDir = env.OPENCLAW_STATE_DIR?.trim()
  const baseDir = stateDir && stateDir.length > 0 ? stateDir : join(homedir(), '.openclaw')
  return join(baseDir, 'morphize.db')
}

export function resolveMorphizeConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): MorphizeOpenClawConfig {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}

  return {
    dbPath: resolveDbPath(obj.dbPath, env),
    tokenBudget: readOptionalInt(obj.tokenBudget, MIN_HARD_LIMIT, MAX_HARD_LIMIT),
    softTokenLimit: readOptionalInt(obj.softTokenLimit, 1_024, MAX_HARD_LIMIT),
    maintenanceReserveTokens: readOptionalInt(obj.maintenanceReserveTokens, 512, 500_000),
    inboxLimit: readOptionalInt(obj.inboxLimit, 1, 500) ?? 40,
    inboxTokenBudget: readOptionalInt(obj.inboxTokenBudget, 256, 500_000),
    inboxCharBudget: readOptionalInt(obj.inboxCharBudget, 1_024, MAX_HARD_LIMIT),
    maxMaintenanceTxPerTurn: readOptionalInt(obj.maxMaintenanceTxPerTurn, 1, 32) ?? 6,
    skipHeartbeat: typeof obj.skipHeartbeat === 'boolean' ? obj.skipHeartbeat : true,
    includeCurrentTurnMessages:
      typeof obj.includeCurrentTurnMessages === 'boolean' ? obj.includeCurrentTurnMessages : true,
  }
}

export function parseMemoryLimitSpec(raw: string): number | null {
  const match = /^(\d+)\s*([km])?$/i.exec(raw.trim())
  if (!match) return null
  const base = Number.parseInt(match[1]!, 10)
  if (!Number.isFinite(base)) return null
  const unit = match[2]?.toLowerCase()
  const multiplier = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1
  const tokens = base * multiplier
  if (!Number.isSafeInteger(tokens) || tokens < MIN_HARD_LIMIT || tokens > MAX_HARD_LIMIT) {
    return null
  }
  return tokens
}

export function computeBudgetOptions(params: {
  config: MorphizeOpenClawConfig
  turn: number
  hostTokenBudget?: number
  sessionHardLimit: number | null
  currentTurnPointerIds?: string[]
}): ProjectOptionsDto {
  const { config, turn, hostTokenBudget, sessionHardLimit, currentTurnPointerIds } = params

  const normalizedHostBudget =
    typeof hostTokenBudget === 'number' && Number.isFinite(hostTokenBudget) && hostTokenBudget > 0
      ? Math.max(MIN_HARD_LIMIT, Math.min(Math.floor(hostTokenBudget), MAX_HARD_LIMIT))
      : DEFAULT_TOKEN_BUDGET

  const effectiveHardLimit =
    sessionHardLimit !== null
      ? Math.max(MIN_HARD_LIMIT, Math.min(sessionHardLimit, MAX_HARD_LIMIT))
      : config.tokenBudget !== undefined
        ? Math.max(MIN_HARD_LIMIT, Math.min(config.tokenBudget, MAX_HARD_LIMIT))
        : normalizedHostBudget

  const effectiveReserve = Math.min(
    Math.max(1, effectiveHardLimit - 1),
    config.maintenanceReserveTokens !== undefined
      ? Math.max(1, config.maintenanceReserveTokens)
      : Math.max(1, Math.floor(effectiveHardLimit / 8)),
  )

  const criticalLimit = Math.max(1, effectiveHardLimit - effectiveReserve)
  const effectiveSoftLimit =
    config.softTokenLimit !== undefined
      ? Math.max(1, Math.min(config.softTokenLimit, criticalLimit))
      : Math.max(1, Math.min(criticalLimit, effectiveHardLimit - Math.floor(effectiveHardLimit / 4)))

  return {
    turn,
    tokenBudget: effectiveHardLimit,
    softTokenLimit: effectiveSoftLimit,
    maintenanceReserveTokens: effectiveReserve,
    inboxLimit: config.inboxLimit,
    ...(config.inboxTokenBudget !== undefined ? { inboxTokenBudget: config.inboxTokenBudget } : {}),
    ...(config.inboxCharBudget !== undefined ? { inboxCharBudget: config.inboxCharBudget } : {}),
    ...(currentTurnPointerIds && currentTurnPointerIds.length > 0
      ? { currentTurnPointerIds }
      : {}),
  }
}
