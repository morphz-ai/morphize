import { createHash } from 'node:crypto'
import type { IngestObservationDto } from '@morphize/core'
import type { AgentContentBlock, AgentMessage } from './openclaw-types.js'

export const MORPHIZE_SNAPSHOT_META_KEY = '__morphizeSnapshot'
export const MORPHIZE_SNAPSHOT_MARKER = '<!-- morphize-context-snapshot -->'

const SKIP_TOOL_NAMES = new Set(['context_tx', 'recall'])
const SYSTEM_ROLES = new Set(['system', 'developer'])

export function isMorphizeSnapshotMessage(msg: AgentMessage | null | undefined): boolean {
  if (!msg || typeof msg !== 'object') return false
  if (msg[MORPHIZE_SNAPSHOT_META_KEY] === true) return true
  if (typeof msg.content === 'string') {
    return msg.content.includes(MORPHIZE_SNAPSHOT_MARKER)
  }
  if (Array.isArray(msg.content)) {
    return msg.content.some(
      (block) =>
        block &&
        typeof block === 'object' &&
        typeof block.text === 'string' &&
        block.text.includes(MORPHIZE_SNAPSHOT_MARKER),
    )
  }
  return false
}

export function createSnapshotMessage(renderedSexpr: string): AgentMessage {
  return {
    role: 'user',
    [MORPHIZE_SNAPSHOT_META_KEY]: true,
    content: [
      {
        type: 'text',
        text: `${MORPHIZE_SNAPSHOT_MARKER}\n${renderedSexpr}`,
      },
    ],
  }
}

export function extractMessageText(content: AgentMessage['content']): string {
  if (typeof content === 'string') {
    return content.trim()
  }
  if (!Array.isArray(content)) {
    return ''
  }

  const parts: string[] = []
  for (const block of content as readonly AgentContentBlock[]) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'thinking') continue
    if (typeof block.text === 'string') {
      const trimmed = block.text.trim()
      if (trimmed.length > 0) {
        parts.push(trimmed)
      }
      continue
    }
    if (
      (block.type === 'toolCall' || block.type === 'tool-call' || block.type === 'tool_use') &&
      typeof block.name === 'string'
    ) {
      if (SKIP_TOOL_NAMES.has(block.name)) continue
      const argsPayload = block.arguments ?? block.input
      let argsText = ''
      if (typeof argsPayload === 'string') {
        argsText = argsPayload
      } else if (argsPayload !== undefined) {
        try {
          argsText = JSON.stringify(argsPayload)
        } catch {
          argsText = ''
        }
      }
      parts.push(argsText ? `[tool-call ${block.name} ${argsText}]` : `[tool-call ${block.name}]`)
    }
  }

  return parts.join('\n').trim()
}

function readToolName(msg: AgentMessage): string | undefined {
  if (typeof msg.toolName === 'string' && msg.toolName.trim().length > 0) {
    return msg.toolName.trim()
  }
  if (typeof msg.tool_name === 'string' && msg.tool_name.trim().length > 0) {
    return msg.tool_name.trim()
  }
  return undefined
}

function computeStableExternalId(
  msg: AgentMessage,
  kind: string,
  body: string,
  occurrence: number,
): string {
  if (typeof msg.id === 'string' && msg.id.trim().length > 0) {
    return `id:${msg.id.trim()}`
  }
  const toolCallId =
    typeof msg.toolCallId === 'string' && msg.toolCallId.trim().length > 0
      ? msg.toolCallId.trim()
      : typeof msg.tool_call_id === 'string' && msg.tool_call_id.trim().length > 0
        ? msg.tool_call_id.trim()
        : undefined
  if (toolCallId && (kind === 'tool_result' || kind === 'assistant_message')) {
    return `${kind}:call:${toolCallId}`
  }
  const ts = msg.timestamp !== undefined ? String(msg.timestamp) : ''
  const toolName = readToolName(msg) ?? ''
  const digest = createHash('sha256')
    .update(kind)
    .update('\u0000')
    .update(toolName)
    .update('\u0000')
    .update(ts)
    .update('\u0000')
    .update(String(occurrence))
    .update('\u0000')
    .update(body)
    .digest('hex')
    .slice(0, 24)
  return `hash:${kind}:${digest}`
}

export interface NormalizedTranscriptResult {
  observations: IngestObservationDto[]
  tailExternalIds: string[]
  tailMessages: AgentMessage[]
  turnCount: number
}

export function extractCurrentTurnTail(messages: readonly AgentMessage[]): {
  startIndex: number
  tailMessages: AgentMessage[]
} {
  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!msg || isMorphizeSnapshotMessage(msg)) continue
    if (msg.role === 'user') {
      lastUserIndex = i
      break
    }
  }

  if (lastUserIndex >= 0) {
    const tail = messages
      .slice(lastUserIndex)
      .filter((msg) => msg && !isMorphizeSnapshotMessage(msg) && !SYSTEM_ROLES.has(msg.role))
    return { startIndex: lastUserIndex, tailMessages: tail }
  }

  // Fallback when no user message is present: retain trailing non-snapshot non-system entries after the last snapshot.
  let start = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isMorphizeSnapshotMessage(messages[i])) {
      start = i + 1
      break
    }
  }
  const tail = messages
    .slice(start)
    .filter((msg) => msg && !isMorphizeSnapshotMessage(msg) && !SYSTEM_ROLES.has(msg.role))
  return { startIndex: start, tailMessages: tail }
}

export function normalizeMessagesForIngest(
  messages: readonly AgentMessage[],
  options: { baseTurn?: number; currentTurnStartIndex?: number } = {},
): NormalizedTranscriptResult {
  let turn = Math.max(1, options.baseTurn ?? 1)
  const observations: IngestObservationDto[] = []
  const tailExternalIds: string[] = []
  const tailMessages: AgentMessage[] = []
  const currentTurnStart = options.currentTurnStartIndex ?? messages.length
  const contentSeenCounts = new Map<string, number>()

  let seenFirstUser = false
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    if (!msg || typeof msg !== 'object') continue
    if (isMorphizeSnapshotMessage(msg)) continue
    if (SYSTEM_ROLES.has(msg.role)) continue

    if (msg.role === 'user') {
      if (seenFirstUser) {
        turn += 1
      } else {
        seenFirstUser = true
      }
    }

    let kind: IngestObservationDto['kind'] | null = null
    let toolName: string | undefined
    let body = extractMessageText(msg.content)

    if (msg.role === 'user') {
      kind = 'user_message'
    } else if (msg.role === 'assistant') {
      kind = 'assistant_message'
    } else if (msg.role === 'toolResult' || msg.role === 'tool') {
      toolName = readToolName(msg)
      if (toolName && SKIP_TOOL_NAMES.has(toolName)) {
        continue
      }
      if (msg.isError === true) {
        if (body.includes('TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE')) {
          continue
        }
        if (body.length > 0 && !body.startsWith('ERROR:')) {
          body = `ERROR: ${body}`
        }
      }
      kind = 'tool_result'
    } else {
      continue
    }

    if (body.length === 0) continue

    const countKey = `${kind}\u0000${toolName ?? ''}\u0000${body}`
    const occurrence = (contentSeenCounts.get(countKey) ?? 0) + 1
    contentSeenCounts.set(countKey, occurrence)

    const externalId = computeStableExternalId(msg, kind, body, occurrence)
    observations.push({
      externalId,
      turn,
      kind,
      ...(toolName ? { toolName } : {}),
      body,
    })

    if (i >= currentTurnStart) {
      tailExternalIds.push(externalId)
      tailMessages.push(msg)
    }
  }

  return {
    observations,
    tailExternalIds,
    tailMessages,
    turnCount: turn,
  }
}

export function normalizeSingleMessage(
  msg: AgentMessage,
  turn = 1,
): IngestObservationDto | null {
  const result = normalizeMessagesForIngest([msg], { baseTurn: turn })
  return result.observations[0] ?? null
}

export function parseJsonlTranscriptMessages(raw: string): AgentMessage[] {
  const messages: AgentMessage[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const record = parsed as Record<string, unknown>
    if (record.type === 'message' && record.message && typeof record.message === 'object') {
      const inner = record.message as AgentMessage
      if (typeof inner.role === 'string') {
        messages.push({
          ...inner,
          ...(typeof record.id === 'string' && !inner.id ? { id: record.id } : {}),
          ...(record.timestamp !== undefined && inner.timestamp === undefined
            ? { timestamp: record.timestamp as number | string }
            : {}),
        })
      }
      continue
    }
    if (typeof record.role === 'string' && record.content !== undefined) {
      messages.push(record as unknown as AgentMessage)
    }
  }
  return messages
}
