import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandDefinitionId, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-host-webserver'
import {
  createUserMessage,
  type AssistantMessage,
  type ContextFormed,
  type ContentBlock,
  type ToolResultMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  MorphizeEngine,
  contextTxToolSpecJson,
  recallToolSpecJson,
  type IngestObservationDto,
  type ProjectOptionsDto,
  type RecallPageDto,
  type TxCommitReceiptDto,
} from '@morphize/core'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'morphize-context': { kind: 'morphize-context' } & ContextFormed
  }
}

export const name = 'morphize'
export const inject = ['agents', 'llm', 'sessions', 'systemPrompt', 'tools'] as const

export interface Config {
  dbPath?: string
  inboxLimit?: number
  tokenBudget?: number
  softTokenLimit?: number
  maintenanceReserveTokens?: number
  inboxTokenBudget?: number
  inboxCharBudget?: number
  maxMaintenanceTxPerTurn?: number
  organizingWindowTicks?: number
  protocolOrder?: number
}

export const Config: z<Config> = z.object({
  dbPath: z.string(),
  inboxLimit: z.number(),
  tokenBudget: z.number(),
  softTokenLimit: z.number(),
  maintenanceReserveTokens: z.number(),
  inboxTokenBudget: z.number(),
  inboxCharBudget: z.number(),
  maxMaintenanceTxPerTurn: z.number(),
  organizingWindowTicks: z.number(),
  protocolOrder: z.number(),
})

interface MaintenanceGateState {
  active: boolean
  turn: number
  maintenanceTxUsed: number
  fuseExhausted: boolean
}

const MAINTENANCE_ALLOWED_TOOLS = new Set(['context_tx', 'recall'])

const SKIP_TOOL_RESULTS = new Set(['context_tx', 'recall'])

const SKIP_USER_MESSAGE_KINDS = new Set([
  'morphize-context',
  'runtime-context',
  'skill-catalog',
  'time-context',
  'agent-instructions',
  'working-directory',
  'tool-registry',
  'ptc-mode',
  'compact-checkpoint',
  'model-selection',
  'todo-reminder',
  'plan-mode',
  'user-approval',
  'action-cards',
  'timeline-priority',
  'cordis-host-runner',
])

function extractTextContent(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text.trim())
    .filter((text) => text.length > 0)
    .join('\n')
}

function resolveDbPath(configured?: string): string {
  if (configured !== undefined && configured.trim().length > 0) {
    return configured.trim()
  }
  const dshHome = process.env.DSH_HOME?.trim()
  const baseDir = dshHome && dshHome.length > 0 ? dshHome : join(homedir(), '.dsh')
  return join(baseDir, 'morphize.db')
}

function summarizeAssistantMessage(msg: AssistantMessage): string {
  const parts: string[] = []
  const text = extractTextContent(msg.content)
  if (text.length > 0) {
    parts.push(text)
  }
  const toolCalls = msg.content.filter(
    (b): b is Extract<ContentBlock, { type: 'tool-call' }> => b.type === 'tool-call',
  )
  for (const call of toolCalls) {
    if (SKIP_TOOL_RESULTS.has(call.name)) continue
    parts.push(`[tool-call ${call.name} ${call.arguments}]`)
  }
  return parts.join('\n').trim()
}

function summarizeToolResult(msg: ToolResultMessage): string {
  const text = extractTextContent(msg.content)
  const status = msg.isError === true ? 'ERROR: ' : ''
  return `${status}${text}`.trim()
}

function isIngestableUserMessage(msg: UserMessage): boolean {
  return !SKIP_USER_MESSAGE_KINDS.has(msg.source.kind)
}

const MIN_HARD_LIMIT = 2_048
const MAX_HARD_LIMIT = 2_000_000
const MAX_JSON_BODY_BYTES = 4_096

function validateSessionIdParam(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 200 || trimmed.includes('..')) {
    return null
  }
  return trimmed
}

function parseMemoryLimitSpec(raw: string): number | null {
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

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function readBoundedJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      totalBytes += chunk.length
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        settled = true
        reject(new Error('Request body exceeds 4KB limit'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw.length === 0 ? {} : JSON.parse(raw))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
  })
}

export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const dbPath = resolveDbPath(config.dbPath)
  const inboxLimit = config.inboxLimit ?? 40
  const configuredTokenBudget = config.tokenBudget
  const configuredSoftLimit = config.softTokenLimit
  const configuredReserveTokens = config.maintenanceReserveTokens
  const inboxTokenBudget = config.inboxTokenBudget
  const inboxCharBudget = config.inboxCharBudget
  const maxMaintenanceTxPerTurn = Math.max(1, config.maxMaintenanceTxPerTurn ?? 6)
  const protocolOrder = config.protocolOrder ?? -500

  const engine = await MorphizeEngine.open(dbPath)
  const maintenanceGates = new Map<string, MaintenanceGateState>()
  const reprojectAfterContextTx = new Set<string>()
  const lastModelInfoBySession = new Map<
    string,
    { contextWindow: number; defaultMaxTokens: number; turn: number }
  >()
  const modelInfoCache = new Map<string, { contextWindow: number; defaultMaxTokens: number }>()
  const sseSubscribers = new Map<string, Set<ServerResponse>>()

  function notifySessionChanged(sessionId: string): void {
    const subs = sseSubscribers.get(sessionId)
    if (!subs || subs.size === 0) return
    const frame = `event: morphize-change\ndata: ${JSON.stringify({ sessionId, ts: Date.now() })}\n\n`
    for (const res of subs) {
      if (res.destroyed || res.writableEnded) {
        subs.delete(res)
        continue
      }
      try {
        res.write(frame)
      } catch {
        subs.delete(res)
      }
    }
    if (subs.size === 0) {
      sseSubscribers.delete(sessionId)
    }
  }

  ctx.effect(() => () => {
    maintenanceGates.clear()
    reprojectAfterContextTx.clear()
    lastModelInfoBySession.clear()
    modelInfoCache.clear()
    for (const subs of sseSubscribers.values()) {
      for (const res of subs) {
        if (!res.destroyed && !res.writableEnded) {
          res.end()
        }
      }
    }
    sseSubscribers.clear()
    return engine.close()
  }, 'morphize-engine')

  function computeBudgetFromWindow(
    contextWindow: number,
    defaultMaxTokens: number,
    turn: number,
    sessionHardLimit: number | null,
  ): {
    options: ProjectOptionsDto
    physicalPromptLimit: number
    contextWindow: number
    sessionHardTokenLimit: number | null
  } {
    const reservedOutput = Math.min(defaultMaxTokens, Math.floor(contextWindow / 2))
    const physicalPromptLimit = Math.max(1_024, contextWindow - reservedOutput)
    const explicitHardLimit =
      sessionHardLimit ??
      (configuredTokenBudget !== undefined && configuredTokenBudget > 0
        ? configuredTokenBudget
        : undefined)
    const effectiveHardLimit =
      sessionHardLimit !== null
        ? Math.max(MIN_HARD_LIMIT, Math.min(sessionHardLimit, physicalPromptLimit))
        : explicitHardLimit !== undefined
          ? Math.max(1, Math.min(explicitHardLimit, physicalPromptLimit))
          : physicalPromptLimit
    const effectiveReserve = Math.min(
      Math.max(1, effectiveHardLimit - 1),
      configuredReserveTokens !== undefined
        ? Math.max(1, configuredReserveTokens)
        : Math.max(1, Math.floor(effectiveHardLimit / 8)),
    )
    const criticalLimit = Math.max(1, effectiveHardLimit - effectiveReserve)
    const effectiveSoftLimit =
      configuredSoftLimit !== undefined
        ? Math.max(1, Math.min(configuredSoftLimit, criticalLimit))
        : Math.max(1, Math.min(criticalLimit, effectiveHardLimit - Math.floor(effectiveHardLimit / 4)))

    return {
      options: {
        turn,
        tokenBudget: effectiveHardLimit,
        softTokenLimit: effectiveSoftLimit,
        maintenanceReserveTokens: effectiveReserve,
        inboxLimit,
        ...(inboxTokenBudget !== undefined ? { inboxTokenBudget } : {}),
        ...(inboxCharBudget !== undefined ? { inboxCharBudget } : {}),
      },
      physicalPromptLimit,
      contextWindow,
      sessionHardTokenLimit: sessionHardLimit,
    }
  }

  async function resolveSessionModelInfo(
    sessionId: string,
    overrideSelection?: { provider?: string; model?: string },
    turnOverride?: number,
    signal?: AbortSignal,
  ): Promise<{ contextWindow: number; defaultMaxTokens: number; turn: number }> {
    const cached = lastModelInfoBySession.get(sessionId)
    const agent = ctx.agents.get(sessionId as SessionId)
    const session = agent?.session ?? ctx.sessions.get(sessionId as SessionId)
    const reqCtx = session?.requestContext()
    const reqHeader = session?.requestHeader()?.config
    const agentSelection = agent?.model?.current()

    const route =
      overrideSelection?.provider && overrideSelection?.model
        ? overrideSelection
        : agentSelection?.provider && agentSelection?.model
          ? agentSelection
          : reqHeader?.provider && reqHeader?.model
            ? reqHeader
            : reqCtx?.provider && reqCtx?.model
              ? reqCtx
              : undefined

    let contextWindow = cached?.contextWindow ?? 128_000
    let defaultMaxTokens = cached?.defaultMaxTokens ?? 8_192
    const turn = turnOverride ?? cached?.turn ?? 1

    if (
      reqCtx?.contextWindow !== undefined &&
      Number.isInteger(reqCtx.contextWindow) &&
      reqCtx.contextWindow > 0 &&
      (!route || (reqCtx.provider === route.provider && reqCtx.model === route.model))
    ) {
      contextWindow = reqCtx.contextWindow
    }

    if (route?.provider && route.model) {
      const cacheKey = `${route.provider}\0${route.model}`
      const cachedModel = modelInfoCache.get(cacheKey)
      if (cachedModel && overrideSelection === undefined) {
        contextWindow = cachedModel.contextWindow
        defaultMaxTokens = cachedModel.defaultMaxTokens
      } else {
        try {
          const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
          const resolvedWindow = info.context?.contextWindow
          if (typeof resolvedWindow === 'number' && Number.isInteger(resolvedWindow) && resolvedWindow > 0) {
            contextWindow = resolvedWindow
          }
          if (
            typeof info.defaultMaxTokens === 'number' &&
            Number.isInteger(info.defaultMaxTokens) &&
            info.defaultMaxTokens >= 0
          ) {
            defaultMaxTokens = info.defaultMaxTokens
          }
          modelInfoCache.set(cacheKey, { contextWindow, defaultMaxTokens })
        } catch {
          // Fall back cleanly if adapter lookup fails or adapter isn't registered yet.
        }
      }
    }

    const resolved = { contextWindow, defaultMaxTokens, turn }
    lastModelInfoBySession.set(sessionId, resolved)
    return resolved
  }

  async function resolveBudgetForStep(
    sessionId: string,
    modelSelection: { provider?: string; model?: string } | undefined,
    turn: number,
    signal: AbortSignal,
  ): Promise<ProjectOptionsDto> {
    const resolvedModel = await resolveSessionModelInfo(sessionId, modelSelection, turn, signal)
    const sessionHardLimit = await engine.getHardTokenLimit(sessionId)
    return computeBudgetFromWindow(
      resolvedModel.contextWindow,
      resolvedModel.defaultMaxTokens,
      resolvedModel.turn,
      sessionHardLimit,
    ).options
  }

  async function buildStatePayload(sessionId: string) {
    const resolvedModel = await resolveSessionModelInfo(sessionId)
    const sessionHardLimit = await engine.getHardTokenLimit(sessionId)
    const resolved = computeBudgetFromWindow(
      resolvedModel.contextWindow,
      resolvedModel.defaultMaxTokens,
      resolvedModel.turn,
      sessionHardLimit,
    )
    const [inspection, pressure, activeObservations] = await Promise.all([
      engine.inspect(sessionId),
      engine.evaluatePressure(sessionId, resolved.options),
      engine.listActiveObservations(sessionId, null, 30),
    ])
    return {
      sessionId,
      inspection,
      pressure,
      budget: {
        effectiveHardLimit: pressure.hardLimit,
        physicalPromptLimit: resolved.physicalPromptLimit,
        contextWindow: resolved.contextWindow,
        sessionHardTokenLimit: sessionHardLimit,
        configuredTokenBudget: configuredTokenBudget ?? null,
      },
      activeObservations,
    }
  }

  // 1. Register static, KV-cache-friendly protocol instructions at node 0.
  ctx.systemPrompt.section({
    name: 'morphize-protocol',
    order: protocolOrder,
    text: engine.staticProtocol(),
    interpolate: false,
  })

  // 2. Register mandatory critical-maintenance tool gate (keeps tool schemas intact for KV cache).
  ctx.on(
    'tools/pre-execute',
    async (exec, next) => {
      const sessionId = exec.agent?.session.id
      if (!sessionId) {
        return next()
      }
      const gate = maintenanceGates.get(sessionId)
      if (!gate?.active || gate.fuseExhausted) {
        return next()
      }
      if (MAINTENANCE_ALLOWED_TOOLS.has(exec.name)) {
        return next()
      }
      return {
        kind: 'deny',
        reason: JSON.stringify({
          status: 'rejected',
          executed: false,
          reason: 'TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE',
          phase: 'critical-maintenance',
          tool: exec.name,
          allowed_tools: ['context_tx', 'recall'],
          guidance:
            'The current Context is in critical-maintenance. Do not repeat this physical tool call; first use context_tx to compact and preserve the latest state required to continue, then wait for the Runtime to provide physical tools again.',
        }),
        info: {
          name: 'MorphizeMaintenanceGate',
          code: 'TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE',
        },
      }
    },
    { prepend: true },
  )

  // 3. Register context_tx & recall tools routed by session ID.
  const txSpec = contextTxToolSpecJson()
  ctx.tools.register(
    defineTool({
      name: txSpec.name,
      description: txSpec.description,
      environment: 'independent',
      parameters: {
        tx: {
          type: 'string',
          description: txSpec.parameterDescription,
          required: true,
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
        },
        render: (_args, value) => {
          const receipt = value as unknown as TxCommitReceiptDto
          return [{ type: 'text', text: receipt.receiptSexpr }]
        },
      },
      execute: async (args, exec) => {
        const sessionId = exec.agent?.session.id
        if (!sessionId) {
          throw new Error('context_tx requires an active Agent session')
        }
        const receipt = await engine.applyContextTx(sessionId, args.tx)
        reprojectAfterContextTx.add(sessionId)
        const gate = maintenanceGates.get(sessionId)
        if (gate?.active) {
          gate.maintenanceTxUsed += 1
        }
        notifySessionChanged(sessionId)
        return receipt as unknown as Record<string, never>
      },
    }),
  )

  const recallSpec = recallToolSpecJson()
  ctx.tools.register(
    defineTool({
      name: recallSpec.name,
      description: recallSpec.description,
      environment: 'independent',
      parameters: {
        mode: {
          type: 'string',
          enum: ['search', 'by_id', 'range', 'retired_frames'],
          description: 'Retrieval mode (defaults to search).',
        },
        query: {
          type: 'string',
          description: 'Lexical search query for search mode (supports English & CJK).',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact refs/IDs for by_id mode (e.g. ["@e1", "f-1", "obs-3"]).',
        },
        from_seq: {
          type: 'integer',
          description: 'Inclusive start observation sequence number for range mode.',
        },
        to_seq: {
          type: 'integer',
          description: 'Inclusive end observation sequence number for range mode.',
        },
        limit: {
          type: 'integer',
          description: 'Max hits per page (1..50, default 10).',
        },
        cursor: {
          type: 'string',
          description: 'Opaque pagination cursor from previous recall result.',
        },
        include_resident: {
          type: 'boolean',
          description: 'Include items currently resident in Context (default false).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
        },
        render: (_args, value) => {
          const page = value as unknown as RecallPageDto
          return [{ type: 'text', text: page.renderedSexpr }]
        },
      },
      execute: async (args, exec) => {
        const sessionId = exec.agent?.session.id
        if (!sessionId) {
          throw new Error('recall requires an active Agent session')
        }
        const page = await engine.recall(sessionId, {
          mode: args.mode,
          query: args.query,
          ids: args.ids,
          fromSeq: args.from_seq,
          toSeq: args.to_seq,
          limit: args.limit,
          cursor: args.cursor,
          includeResident: args.include_resident,
        })
        return page as unknown as Record<string, never>
      },
    }),
  )

  // Serialize per-session pre-step projection & ingestion.
  const sessionLocks = new Map<string, Promise<void>>()
  async function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = sessionLocks.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const nextLock = new Promise<void>((resolve) => {
      release = resolve
    })
    sessionLocks.set(sessionId, prev.then(() => nextLock, () => nextLock))
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  // 4. Turn-boundary Structured Context projection via SessionSurface replacement.
  ctx.on(
    'agent/pre-step',
    async ({ agent, turn, step, signal, modelSelection }, next): Promise<PreStepDecision> => {
      const decision = await next()
      if (decision.kind === 'reject' || signal.aborted) {
        return decision
      }
      // Preserve native One-Shot Continuation for ordinary in-turn tool-call steps (step > 1),
      // except immediately after context_tx commits so the updated Projection is reflected right away.
      if (step !== 1 && !reprojectAfterContextTx.has(agent.session.id)) {
        return decision
      }

      const { session } = agent
      return withSessionLock(session.id, async () => {
        const wasContextTxReproject = reprojectAfterContextTx.delete(session.id)
        const head = await engine.ensureContext(session.id)
        const fromSeq = Math.max(0, head.lastHostSeq + 1)
        const unseenEvents: readonly SessionEvent[] = await session.readEvents(fromSeq as never)

        // Track tool names for tool/call -> tool/result correlation and current turn counter.
        let trackedTurn = Math.max(1, turn - 1)
        const callNames = new Map<string, string>()
        let lastAssistantSeq: SessionSeq | undefined
        const committedInputs: IngestObservationDto[] = []

        for (const event of unseenEvents) {
          if (event.type === 'turn/start') {
            trackedTurn = event.data.turn
            continue
          }
          if (event.type === 'tool/call') {
            callNames.set(event.data.callId, event.data.name)
            continue
          }
          if (event.type === 'user/message') {
            if (!isIngestableUserMessage(event.data)) continue
            const body = extractTextContent(event.data.content)
            if (body.length === 0) continue
            committedInputs.push({
              externalId: event.data.id,
              hostSeq: event.seq,
              turn: trackedTurn,
              kind: 'user_message',
              body,
            })
          } else if (event.type === 'assistant/message') {
            lastAssistantSeq = event.seq
            const body = summarizeAssistantMessage(event.data.message)
            if (body.length === 0) continue
            committedInputs.push({
              externalId: event.data.message.id,
              hostSeq: event.seq,
              turn: event.data.turn,
              kind: 'assistant_message',
              body,
            })
          } else if (event.type === 'tool/result') {
            const toolName = callNames.get(event.data.message.toolCallId)
            if (toolName && SKIP_TOOL_RESULTS.has(toolName)) {
              continue
            }
            const body = summarizeToolResult(event.data.message)
            if (
              event.data.message.isError === true &&
              body.includes('TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE')
            ) {
              continue
            }
            if (body.length === 0) continue
            committedInputs.push({
              externalId: event.data.message.id,
              hostSeq: event.seq,
              turn: event.data.turn,
              kind: 'tool_result',
              ...(toolName ? { toolName } : {}),
              body,
            })
          }
        }

        const hasNonContextTxToolInLastStep =
          lastAssistantSeq !== undefined &&
          unseenEvents.some(
            (event) =>
              event.type === 'tool/result' &&
              event.seq > lastAssistantSeq! &&
              callNames.get(event.data.message.toolCallId) !== 'context_tx',
          )

        if (committedInputs.length > 0) {
          await engine.ingestObservations(session.id, committedInputs)
        }

        // Pre-ingest incoming Turn-k user messages so they have @eN pointers immediately
        // and reconcile cleanly via externalId once ReactLoopAgent.step() appends them.
        const incomingInputs: IngestObservationDto[] = []
        for (const msg of decision.messages) {
          if (!isIngestableUserMessage(msg)) continue
          const body = extractTextContent(msg.content)
          if (body.length === 0) continue
          incomingInputs.push({
            externalId: msg.id,
            turn,
            kind: 'user_message',
            body,
          })
        }

        const currentTurnPointerIds: string[] = []
        if (incomingInputs.length > 0) {
          const preIngest = await engine.ingestObservations(session.id, incomingInputs)
          for (const item of preIngest.items) {
            currentTurnPointerIds.push(item.id)
          }
        }

        const stepBudgetOptions = await resolveBudgetForStep(session.id, modelSelection, turn, signal)
        const projectOptions: ProjectOptionsDto = {
          ...stepBudgetOptions,
          ...(currentTurnPointerIds.length > 0 ? { currentTurnPointerIds } : {}),
        }
        const projected = await engine.project(session.id, projectOptions)
        notifySessionChanged(session.id)

        if (projected.pressure.level === 'critical') {
          const prevGate = maintenanceGates.get(session.id)
          const used = prevGate && prevGate.turn === turn ? prevGate.maintenanceTxUsed : 0
          const fuseExhausted = used >= maxMaintenanceTxPerTurn
          maintenanceGates.set(session.id, {
            active: !fuseExhausted,
            turn,
            maintenanceTxUsed: used,
            fuseExhausted,
          })
        } else {
          maintenanceGates.delete(session.id)
        }

        const contextMessage = createUserMessage({
          content: [{ type: 'text', text: projected.renderedSexpr }],
          source: {
            kind: 'morphize-context',
            form: 'snapshot',
            sections: [{ name: 'morphize-context', text: projected.renderedSexpr }],
          },
        })

        const nodes = session.surface.nodes
        const systemNodes = session.surface.systemNodes
        const hasSystemHead =
          nodes.length > 0 && systemNodes.length > 0 && systemNodes[0]!.seq === nodes[0]
        const replaceable: readonly SessionSeq[] = hasSystemHead ? nodes.slice(1) : nodes
        let replaceRange: readonly SessionSeq[] = replaceable
        if (
          wasContextTxReproject &&
          step > 1 &&
          hasNonContextTxToolInLastStep &&
          lastAssistantSeq !== undefined
        ) {
          const splitIdx = replaceable.indexOf(lastAssistantSeq)
          if (splitIdx > 0) {
            replaceRange = replaceable.slice(0, splitIdx)
          }
        }

        if (replaceRange.length > 0) {
          session.append('user/message', contextMessage, {
            surfaceOp: {
              op: 'replace',
              startSeq: replaceRange[0]!,
              endSeq: replaceRange[replaceRange.length - 1]!,
            },
            sourceEventSeqs: [...replaceRange],
          })
          return decision
        }

        return {
          ...decision,
          messages: [contextMessage, ...decision.messages],
        }
      })
    },
    { prepend: true },
  )

  // 5. Optional WebServer HTTP + SSE API for DSH Web Memory UI.
  ctx.inject(['webServer'], (webCtx) => {
    interface DshConnectionAdmission {
      requestRejection?: (request: IncomingMessage) => number | undefined
      admit?: (
        request: IncomingMessage,
      ) => { peer?: { signal?: { aborted?: boolean } }; rejection?: number } | undefined
    }

    const resolveHttpRejectionStatus = (
      req: IncomingMessage,
      admittedPeer: unknown,
    ): number | null => {
      // 1. DSH >= 0.2.3 enforces `auth: 'required'` on webServer and passes the admitted Peer.
      if (admittedPeer !== undefined && admittedPeer !== null) {
        const signal = (admittedPeer as { signal?: { aborted?: boolean } }).signal
        return signal?.aborted ? 401 : null
      }

      // 2. DSH < 0.2.3 (where `auth: 'required'` is ignored) or direct invocation:
      //    enforce DSH host admission via connection.requestRejection / connection.admit.
      const connection = webCtx.get('connection' as never) as DshConnectionAdmission | undefined
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection(req)
        return typeof rejection === 'number' ? rejection : null
      }
      if (connection && typeof connection.admit === 'function') {
        const admission = connection.admit(req)
        if (admission && typeof admission.rejection === 'number') {
          return admission.rejection
        }
        if (admission && admission.peer !== undefined && admission.peer !== null) {
          return admission.peer.signal?.aborted ? 401 : null
        }
        return 401
      }

      // 3. Fail closed when neither an admitted Peer nor DSH connection admission is available.
      return 503
    }

    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'prefix',
          path: '/api/morphize',
          auth: 'required',
          handler: async (req, res, peer) => {
            const rejectionStatus = resolveHttpRejectionStatus(req, peer)
            if (rejectionStatus !== null) {
              res.writeHead(rejectionStatus)
              res.end()
              return
            }

            try {
              const url = new URL(req.url ?? '/api/morphize', 'http://dsh.invalid')
              const method = req.method ?? 'GET'
              const subPath = url.pathname.replace(/^\/api\/morphize/, '') || '/'

              if (method === 'GET' && subPath === '/state') {
                const sessionId = validateSessionIdParam(url.searchParams.get('sessionId'))
                if (!sessionId) {
                  sendJson(res, 400, { error: 'Missing or invalid sessionId' })
                  return
                }
                const payload = await buildStatePayload(sessionId)
                sendJson(res, 200, payload)
                return
              }

              if (method === 'GET' && subPath === '/context') {
                const sessionId = validateSessionIdParam(url.searchParams.get('sessionId'))
                if (!sessionId) {
                  sendJson(res, 400, { error: 'Missing or invalid sessionId' })
                  return
                }
                const resolvedModel = await resolveSessionModelInfo(sessionId)
                const sessionHardLimit = await engine.getHardTokenLimit(sessionId)
                const resolved = computeBudgetFromWindow(
                  resolvedModel.contextWindow,
                  resolvedModel.defaultMaxTokens,
                  resolvedModel.turn,
                  sessionHardLimit,
                )
                const projected = await engine.previewProjection(sessionId, resolved.options)
                sendJson(res, 200, { sessionId, ...projected })
                return
              }

              if (method === 'GET' && subPath === '/observations') {
                const sessionId = validateSessionIdParam(url.searchParams.get('sessionId'))
                if (!sessionId) {
                  sendJson(res, 400, { error: 'Missing or invalid sessionId' })
                  return
                }
                const beforeRaw = url.searchParams.get('beforeSeq')
                const limitRaw = url.searchParams.get('limit')
                const beforeSeq =
                  beforeRaw !== null && /^\d+$/.test(beforeRaw)
                    ? Number.parseInt(beforeRaw, 10)
                    : null
                const limit =
                  limitRaw !== null && /^\d+$/.test(limitRaw)
                    ? Math.max(1, Math.min(50, Number.parseInt(limitRaw, 10)))
                    : 30
                const page = await engine.listActiveObservations(sessionId, beforeSeq, limit)
                sendJson(res, 200, page)
                return
              }

              if (method === 'POST' && subPath === '/limit') {
                const body = await readBoundedJsonBody(req)
                if (typeof body !== 'object' || body === null) {
                  sendJson(res, 400, { error: 'Invalid JSON body' })
                  return
                }
                const record = body as Record<string, unknown>
                const sessionId = validateSessionIdParam(record.sessionId)
                if (!sessionId) {
                  sendJson(res, 400, { error: 'Missing or invalid sessionId' })
                  return
                }
                const rawLimit = record.hardTokenLimit
                if (
                  rawLimit !== null &&
                  rawLimit !== undefined &&
                  (typeof rawLimit !== 'number' ||
                    !Number.isInteger(rawLimit) ||
                    rawLimit < MIN_HARD_LIMIT ||
                    rawLimit > MAX_HARD_LIMIT)
                ) {
                  sendJson(res, 400, {
                    error: `hardTokenLimit must be null or an integer between ${MIN_HARD_LIMIT} and ${MAX_HARD_LIMIT}`,
                  })
                  return
                }
                await engine.setHardTokenLimit(
                  sessionId,
                  rawLimit === undefined ? null : (rawLimit as number | null),
                )
                const payload = await buildStatePayload(sessionId)
                if (payload.pressure.level !== 'critical') {
                  maintenanceGates.delete(sessionId)
                }
                notifySessionChanged(sessionId)
                sendJson(res, 200, payload)
                return
              }

              if (method === 'GET' && subPath === '/recall') {
                const sessionId = validateSessionIdParam(url.searchParams.get('sessionId'))
                if (!sessionId) {
                  sendJson(res, 400, { error: 'Missing or invalid sessionId' })
                  return
                }
                const mode = url.searchParams.get('mode') ?? 'search'
                const query = url.searchParams.get('query') ?? undefined
                const idsRaw = url.searchParams.get('ids')
                const ids =
                  idsRaw !== null && idsRaw.trim().length > 0
                    ? idsRaw
                        .split(',')
                        .map((item) => item.trim())
                        .filter((item) => item.length > 0)
                    : undefined
                const fromSeqRaw = url.searchParams.get('fromSeq')
                const toSeqRaw = url.searchParams.get('toSeq')
                const limitRaw = url.searchParams.get('limit')
                const cursor = url.searchParams.get('cursor') ?? undefined
                const includeResident = url.searchParams.get('includeResident') === 'true'
                const page = await engine.recall(sessionId, {
                  mode,
                  query,
                  ids,
                  fromSeq:
                    fromSeqRaw !== null && /^\d+$/.test(fromSeqRaw)
                      ? Number.parseInt(fromSeqRaw, 10)
                      : undefined,
                  toSeq:
                    toSeqRaw !== null && /^\d+$/.test(toSeqRaw)
                      ? Number.parseInt(toSeqRaw, 10)
                      : undefined,
                  limit:
                    limitRaw !== null && /^\d+$/.test(limitRaw)
                      ? Math.max(1, Math.min(50, Number.parseInt(limitRaw, 10)))
                      : 20,
                  cursor,
                  includeResident,
                })
                sendJson(res, 200, page)
                return
              }

              if (method === 'GET' && subPath === '/events') {
                const sessionId = validateSessionIdParam(url.searchParams.get('sessionId'))
                if (!sessionId) {
                  sendJson(res, 400, { error: 'Missing or invalid sessionId' })
                  return
                }
                res.writeHead(200, {
                  'Content-Type': 'text/event-stream; charset=utf-8',
                  'Cache-Control': 'no-cache, no-transform',
                  Connection: 'keep-alive',
                })
                res.write(': connected\n\n')
                let subs = sseSubscribers.get(sessionId)
                if (!subs) {
                  subs = new Set()
                  sseSubscribers.set(sessionId, subs)
                }
                subs.add(res)
                const cleanup = () => {
                  const set = sseSubscribers.get(sessionId)
                  if (set) {
                    set.delete(res)
                    if (set.size === 0) {
                      sseSubscribers.delete(sessionId)
                    }
                  }
                }
                req.on('close', cleanup)
                res.on('close', cleanup)
                return
              }

              sendJson(res, 404, { error: `Unknown morphize route: ${subPath}` })
            } catch (error) {
              sendJson(res, 500, {
                error: error instanceof Error ? error.message : String(error),
              })
            }
          },
        }),
      'morphize: /api/morphize routes',
    )
  })

  // 6. Optional /context slash command for controlling per-session active context hard limit.
  ctx.inject(['commands'], (cmdCtx) => {
    cmdCtx.effect(
      () =>
        cmdCtx.commands.register({
          definitionId: '@morphize/dsh:context' as CommandDefinitionId,
          name: 'context',
          description: 'Inspect or configure Morphize active context hard limit (e.g. /context 64k, /context auto)',
          input: { hint: '[status | auto | 32k | 64k | 128k | 256k | 512k]' },
          handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
            const sessionId = invocation.agent.session.id
            const arg = invocation.rawInput.trim()
            if (arg.length === 0 || arg.toLowerCase() === 'status') {
              const state = await buildStatePayload(sessionId)
              const modeLabel =
                state.budget.sessionHardTokenLimit !== null
                  ? `${state.budget.sessionHardTokenLimit.toLocaleString('en-US')} (session override)`
                  : `${state.budget.effectiveHardLimit.toLocaleString('en-US')} (auto)`
              return {
                kind: 'success',
                text: `Morphize Active Context: ${state.pressure.estimatedTokens.toLocaleString('en-US')} / ${modeLabel} tokens (${state.pressure.level}) · Mind ${state.inspection.activeFrames} frames · Inbox ${state.pressure.activeObservations} active · Archive ${state.inspection.retiredObservations} retired`,
              }
            }
            const lower = arg.toLowerCase()
            if (lower === 'auto' || lower === 'reset') {
              await engine.setHardTokenLimit(sessionId, null)
              const state = await buildStatePayload(sessionId)
              if (state.pressure.level !== 'critical') {
                maintenanceGates.delete(sessionId)
              }
              notifySessionChanged(sessionId)
              return {
                kind: 'success',
                text: `Morphize Hard Limit reset to Auto (${state.budget.effectiveHardLimit.toLocaleString('en-US')} tokens).`,
              }
            }
            const parsed = parseMemoryLimitSpec(arg)
            if (parsed === null) {
              return {
                kind: 'error',
                text: `Invalid context limit "${arg}". Usage: /context [status | auto | reset | 32k | 64k | 128k | 256k | 512k | <tokens>]`,
              }
            }
            await engine.setHardTokenLimit(sessionId, parsed)
            const state = await buildStatePayload(sessionId)
            if (state.pressure.level !== 'critical') {
              maintenanceGates.delete(sessionId)
            }
            notifySessionChanged(sessionId)
            return {
              kind: 'success',
              text: `Morphize Hard Limit set to ${parsed.toLocaleString('en-US')} tokens (effective ${state.budget.effectiveHardLimit.toLocaleString('en-US')}, pressure ${state.pressure.level}).`,
            }
          },
        }),
      'morphize: /context command',
    )
  })
}
