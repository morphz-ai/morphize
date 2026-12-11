import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  MorphizeEngine,
  type ContextInspectionDto,
  type ContextPressureDto,
  type ProjectedContextDto,
  type RecallPageDto,
  type RecallRequestDto,
  type TxCommitReceiptDto,
} from '@morphize/core'
import {
  computeBudgetOptions,
  parseMemoryLimitSpec,
  type MorphizeOpenClawConfig,
} from './config.js'
import {
  createSnapshotMessage,
  extractCurrentTurnTail,
  normalizeMessagesForIngest,
  normalizeSingleMessage,
  parseJsonlTranscriptMessages,
} from './messages.js'
import type {
  AfterTurnParams,
  AgentMessage,
  AssembleParams,
  AssembleResult,
  BeforeToolCallResult,
  BootstrapParams,
  BootstrapResult,
  CompactParams,
  CompactResult,
  ContextEngine,
  ContextEngineInfo,
  IngestBatchParams,
  IngestBatchResult,
  IngestParams,
  IngestResult,
} from './openclaw-types.js'

const MAINTENANCE_ALLOWED_TOOLS = new Set(['context_tx', 'recall'])

interface MaintenanceGateState {
  active: boolean
  turn: number
  maintenanceTxUsed: number
  fuseExhausted: boolean
}

export function resolveContextId(sessionId?: string, sessionKey?: string): string {
  const id = sessionId?.trim()
  if (id && id.length > 0) return id
  const key = sessionKey?.trim()
  if (key && key.length > 0) return key
  throw new Error('Morphize context engine requires a non-empty sessionId or sessionKey.')
}

export class MorphizeOpenClawEngine implements ContextEngine {
  readonly info: ContextEngineInfo = {
    id: 'morphize',
    name: 'Morphize Structured Context Engine',
    version: '0.1.2',
    ownsCompaction: true,
    acceptedHostParams: ['sessionKey'],
  }

  private readonly config: MorphizeOpenClawConfig
  private enginePromise: Promise<MorphizeEngine> | null = null
  private readonly sessionLocks = new Map<string, Promise<void>>()
  private readonly sessionTurns = new Map<string, number>()
  private readonly lastHostBudget = new Map<string, number>()
  private readonly maintenanceGates = new Map<string, MaintenanceGateState>()
  private closed = false

  constructor(config: MorphizeOpenClawConfig) {
    this.config = config
  }

  private async getEngine(): Promise<MorphizeEngine> {
    if (this.closed) {
      throw new Error('MorphizeOpenClawEngine has already been disposed.')
    }
    if (!this.enginePromise) {
      mkdirSync(dirname(this.config.dbPath), { recursive: true })
      this.enginePromise = MorphizeEngine.open(this.config.dbPath)
    }
    return this.enginePromise
  }

  private async withSessionLock<T>(contextId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(contextId) ?? Promise.resolve()
    let release!: () => void
    const nextLock = new Promise<void>((resolve) => {
      release = resolve
    })
    this.sessionLocks.set(contextId, prev.then(() => nextLock, () => nextLock))
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private async resolveStepBudget(
    engine: MorphizeEngine,
    contextId: string,
    turn: number,
    hostTokenBudget?: number,
    currentTurnPointerIds?: string[],
  ) {
    if (typeof hostTokenBudget === 'number' && Number.isFinite(hostTokenBudget) && hostTokenBudget > 0) {
      this.lastHostBudget.set(contextId, hostTokenBudget)
    }
    const effectiveHostBudget = hostTokenBudget ?? this.lastHostBudget.get(contextId)
    const sessionHardLimit = await engine.getHardTokenLimit(contextId)
    return computeBudgetOptions({
      config: this.config,
      turn,
      hostTokenBudget: effectiveHostBudget,
      sessionHardLimit,
      currentTurnPointerIds,
    })
  }

  private updateGateFromPressure(
    contextId: string,
    turn: number,
    pressure: ContextPressureDto,
  ): MaintenanceGateState | null {
    if (pressure.level === 'critical') {
      const prev = this.maintenanceGates.get(contextId)
      const used = prev && prev.turn === turn ? prev.maintenanceTxUsed : 0
      const fuseExhausted = used >= this.config.maxMaintenanceTxPerTurn
      const next: MaintenanceGateState = {
        active: !fuseExhausted,
        turn,
        maintenanceTxUsed: used,
        fuseExhausted,
      }
      this.maintenanceGates.set(contextId, next)
      return next
    }
    this.maintenanceGates.delete(contextId)
    return null
  }

  async bootstrap(params: BootstrapParams): Promise<BootstrapResult> {
    const contextId = resolveContextId(params.sessionId, params.sessionKey)
    return this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)

      let importedMessages = 0
      if (params.sessionFile && existsSync(params.sessionFile)) {
        const raw = readFileSync(params.sessionFile, 'utf8')
        const transcript = parseJsonlTranscriptMessages(raw)
        if (transcript.length > 0) {
          const normalized = normalizeMessagesForIngest(transcript, { baseTurn: 1 })
          if (normalized.observations.length > 0) {
            const receipt = await engine.ingestObservations(contextId, normalized.observations)
            importedMessages = receipt.insertedCount
          }
          this.sessionTurns.set(contextId, Math.max(1, normalized.turnCount))
        }
      }

      return {
        bootstrapped: true,
        importedMessages,
      }
    })
  }

  async ingest(params: IngestParams): Promise<IngestResult> {
    if (this.config.skipHeartbeat && params.isHeartbeat) {
      return { ingested: false }
    }
    const contextId = resolveContextId(params.sessionId, params.sessionKey)
    return this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)
      const currentTurn = this.sessionTurns.get(contextId) ?? 1
      const nextTurn = params.message.role === 'user' ? currentTurn + 1 : currentTurn
      const obs = normalizeSingleMessage(params.message, nextTurn)
      if (!obs) {
        return { ingested: false }
      }
      const receipt = await engine.ingestObservations(contextId, [obs])
      this.sessionTurns.set(contextId, nextTurn)
      return { ingested: receipt.insertedCount > 0 }
    })
  }

  async ingestBatch(params: IngestBatchParams): Promise<IngestBatchResult> {
    if (this.config.skipHeartbeat && params.isHeartbeat) {
      return { ingestedCount: 0 }
    }
    if (params.messages.length === 0) {
      return { ingestedCount: 0 }
    }
    const contextId = resolveContextId(params.sessionId, params.sessionKey)
    return this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)
      const normalized = normalizeMessagesForIngest(params.messages, { baseTurn: 1 })
      if (normalized.observations.length === 0) {
        return { ingestedCount: 0 }
      }
      const receipt = await engine.ingestObservations(contextId, normalized.observations)
      this.sessionTurns.set(contextId, Math.max(1, normalized.turnCount))
      return { ingestedCount: receipt.insertedCount }
    })
  }

  async assemble(params: AssembleParams): Promise<AssembleResult> {
    const contextId = resolveContextId(params.sessionId, params.sessionKey)
    return this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)

      const { startIndex, tailMessages } = extractCurrentTurnTail(params.messages)
      const normalized = normalizeMessagesForIngest(params.messages, {
        baseTurn: 1,
        currentTurnStartIndex: startIndex,
      })

      const extToObsId = new Map<string, string>()
      if (normalized.observations.length > 0) {
        const receipt = await engine.ingestObservations(contextId, normalized.observations)
        for (const item of receipt.items) {
          if (item.externalId) {
            extToObsId.set(item.externalId, item.id)
          }
        }
      }

      const turn = Math.max(1, normalized.turnCount)
      this.sessionTurns.set(contextId, turn)

      const currentTurnPointerIds: string[] = []
      for (const extId of normalized.tailExternalIds) {
        const obsId = extToObsId.get(extId)
        if (obsId && !currentTurnPointerIds.includes(obsId)) {
          currentTurnPointerIds.push(obsId)
        }
      }

      const budgetOptions = await this.resolveStepBudget(
        engine,
        contextId,
        turn,
        params.tokenBudget,
        currentTurnPointerIds,
      )
      const projected = await engine.project(contextId, budgetOptions)
      this.updateGateFromPressure(contextId, turn, projected.pressure)

      const systemPromptAddition = engine.staticProtocol(this.buildHostProtocolClauses(projected))
      const snapshotMessage = createSnapshotMessage(projected.renderedSexpr)
      const assembledMessages: AgentMessage[] = this.config.includeCurrentTurnMessages
        ? [snapshotMessage, ...tailMessages]
        : [snapshotMessage]

      return {
        messages: assembledMessages,
        estimatedTokens: projected.estimatedTokens,
        systemPromptAddition,
      }
    })
  }

  async afterTurn(params: AfterTurnParams): Promise<void> {
    if (this.config.skipHeartbeat && params.isHeartbeat) {
      return
    }
    const contextId = resolveContextId(params.sessionId, params.sessionKey)
    await this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)

      const startIdx =
        typeof params.prePromptMessageCount === 'number' && params.prePromptMessageCount >= 0
          ? Math.min(params.prePromptMessageCount, params.messages.length)
          : 0
      const baseTurn = this.sessionTurns.get(contextId) ?? 1

      // Prefer incremental slice when prePromptMessageCount is provided, falling back to full idempotent normalization.
      const slice = startIdx > 0 ? params.messages.slice(startIdx) : params.messages
      const normalized = normalizeMessagesForIngest(slice, {
        baseTurn: startIdx > 0 ? baseTurn : 1,
      })

      if (normalized.observations.length > 0) {
        await engine.ingestObservations(contextId, normalized.observations)
      }
      const turn = Math.max(1, startIdx > 0 ? Math.max(baseTurn, normalized.turnCount) : normalized.turnCount)
      this.sessionTurns.set(contextId, turn)

      const budgetOptions = await this.resolveStepBudget(engine, contextId, turn, params.tokenBudget)
      const pressure = await engine.evaluatePressure(contextId, budgetOptions)
      this.updateGateFromPressure(contextId, turn, pressure)
    })
  }

  async compact(params: CompactParams): Promise<CompactResult> {
    const contextId = resolveContextId(params.sessionId, params.sessionKey)
    return this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)

      if (params.messages && params.messages.length > 0) {
        const normalized = normalizeMessagesForIngest(params.messages, { baseTurn: 1 })
        if (normalized.observations.length > 0) {
          await engine.ingestObservations(contextId, normalized.observations)
        }
        this.sessionTurns.set(contextId, Math.max(1, normalized.turnCount))
      }

      const turn = this.sessionTurns.get(contextId) ?? 1
      const budgetOptions = await this.resolveStepBudget(engine, contextId, turn, params.tokenBudget)
      const projected = await engine.project(contextId, budgetOptions)
      const tokensBefore = params.currentTokenCount ?? projected.estimatedTokens
      const tokensAfter = projected.estimatedTokens
      const needsMaintenance =
        params.force === true ||
        projected.pressure.level === 'warning' ||
        projected.pressure.level === 'critical' ||
        projected.pressure.nonResidentObservations > 0

      if (projected.pressure.level === 'critical' || params.force === true) {
        this.maintenanceGates.set(contextId, {
          active: true,
          turn,
          maintenanceTxUsed: 0,
          fuseExhausted: false,
        })
      } else {
        this.updateGateFromPressure(contextId, turn, projected.pressure)
      }

      return {
        ok: true,
        compacted: needsMaintenance,
        reason: needsMaintenance
          ? `Morphize ${projected.pressure.level} context state prepared (${projected.pressure.activeObservations} active Inbox items, ${projected.pressure.activeFrames} Mind frames); use context_tx to distill & retire items cleanly.`
          : 'Morphize active context already fits within token budget.',
        result: {
          tokensBefore,
          tokensAfter,
          details: {
            pressure: projected.pressure,
            manifest: projected.manifest,
          },
        },
      }
    })
  }

  async executeContextTx(
    contextId: string,
    txSexpr: string,
  ): Promise<{ receipt: TxCommitReceiptDto; pressure: ContextPressureDto }> {
    return this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)
      const receipt = await engine.applyContextTx(contextId, txSexpr)

      const turn = this.sessionTurns.get(contextId) ?? 1
      const gate = this.maintenanceGates.get(contextId)
      if (gate?.active) {
        gate.maintenanceTxUsed += 1
      }

      const budgetOptions = await this.resolveStepBudget(engine, contextId, turn)
      const pressure = await engine.evaluatePressure(contextId, budgetOptions)
      this.updateGateFromPressure(contextId, turn, pressure)

      return { receipt, pressure }
    })
  }

  async executeRecall(contextId: string, request: RecallRequestDto): Promise<RecallPageDto> {
    return this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)
      return engine.recall(contextId, request)
    })
  }

  checkBeforeToolCall(contextId: string | undefined, toolName: string): BeforeToolCallResult | undefined {
    if (!contextId) return undefined
    const gate = this.maintenanceGates.get(contextId)
    if (!gate || !gate.active || gate.fuseExhausted) {
      return undefined
    }
    if (MAINTENANCE_ALLOWED_TOOLS.has(toolName)) {
      return undefined
    }
    return {
      block: true,
      blockReason:
        `TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE: Morphize critical context maintenance is required before calling "${toolName}". ` +
        `Call "context_tx" first to derive/retire Inbox observations into Mind and free active tokens (or "recall" if needed).`,
    }
  }

  async getStatus(contextId: string): Promise<{
    inspection: ContextInspectionDto
    pressure: ContextPressureDto
    gate: MaintenanceGateState | null
  }> {
    return this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)
      const turn = this.sessionTurns.get(contextId) ?? 1
      const budgetOptions = await this.resolveStepBudget(engine, contextId, turn)
      const [inspection, pressure] = await Promise.all([
        engine.inspect(contextId),
        engine.evaluatePressure(contextId, budgetOptions),
      ])
      return {
        inspection,
        pressure,
        gate: this.maintenanceGates.get(contextId) ?? null,
      }
    })
  }

  async setHardLimit(contextId: string, spec: string): Promise<number | null> {
    const trimmed = spec.trim().toLowerCase()
    const target = trimmed === 'auto' || trimmed === 'reset' ? null : parseMemoryLimitSpec(trimmed)
    if (trimmed !== 'auto' && trimmed !== 'reset' && target === null) {
      throw new Error(
        `Invalid limit "${spec}". Use "auto" or a token budget between 2048 and 2000000 (e.g. 32k, 64k, 128k).`,
      )
    }
    return this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)
      const updated = await engine.setHardTokenLimit(contextId, target)
      const turn = this.sessionTurns.get(contextId) ?? 1
      const budgetOptions = await this.resolveStepBudget(engine, contextId, turn)
      const pressure = await engine.evaluatePressure(contextId, budgetOptions)
      this.updateGateFromPressure(contextId, turn, pressure)
      return updated
    })
  }

  async inspectSession(contextId: string): Promise<ContextInspectionDto> {
    return this.withSessionLock(contextId, async () => {
      const engine = await this.getEngine()
      await engine.ensureContext(contextId)
      return engine.inspect(contextId)
    })
  }

  clearSessionEphemeralState(contextId?: string): void {
    if (!contextId) return
    this.maintenanceGates.delete(contextId)
    this.sessionTurns.delete(contextId)
    this.lastHostBudget.delete(contextId)
  }

  async dispose(): Promise<void> {
    this.closed = true
    this.maintenanceGates.clear()
    this.sessionTurns.clear()
    this.lastHostBudget.clear()
    if (this.enginePromise) {
      const engine = await this.enginePromise
      this.enginePromise = null
      await engine.close()
    }
  }

  private buildHostProtocolClauses(projected: ProjectedContextDto) {
    const clauses = [
      {
        name: 'openclaw-host-binding',
        body:
          '(rule "Current-turn raw messages appear right below the Morphize snapshot. ' +
          'Treat older turns as managed in (mind ...) and (inbox ...) and use `recall` to retrieve retired details.")',
      },
    ]
    if (projected.pressure.level === 'critical') {
      clauses.push({
        name: 'openclaw-critical-gate',
        body:
          '(warning "CRITICAL pressure active: non-maintenance physical tools are temporarily gated until `context_tx` lowers active context tokens.")',
      })
    }
    return clauses
  }
}
