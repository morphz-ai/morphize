import { contextTxToolSpecJson, recallToolSpecJson } from '@morphize/core'
import { resolveContextId, type MorphizeOpenClawEngine } from './engine.js'
import type { OpenClawToolDefinition, OpenClawToolExecutionContext } from './openclaw-types.js'

export function createContextTxTool(
  getEngine: () => MorphizeOpenClawEngine,
  ctx: OpenClawToolExecutionContext,
): OpenClawToolDefinition {
  const spec = contextTxToolSpecJson()
  return {
    name: spec.name,
    label: 'Morphize Context Transaction',
    description: `${spec.description}\n\nArgument schema note: ${spec.parameterDescription}`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tx: {
          type: 'string',
          description:
            'S-expression transaction: (context-tx (base-version N) (reason "...") ...ops)',
        },
      },
      required: ['tx'],
    },
    async execute(_toolCallId, params) {
      const tx = typeof params.tx === 'string' ? params.tx.trim() : ''
      if (!tx) {
        throw new Error('context_tx requires a non-empty "tx" S-expression string.')
      }
      const contextId = resolveContextId(ctx.sessionId, ctx.sessionKey)
      const { receipt, pressure } = await getEngine().executeContextTx(contextId, tx)
      return {
        content: [{ type: 'text', text: receipt.receiptSexpr }],
        details: {
          receipt,
          pressure,
        },
      }
    },
  }
}

export function createRecallTool(
  getEngine: () => MorphizeOpenClawEngine,
  ctx: OpenClawToolExecutionContext,
): OpenClawToolDefinition {
  const spec = recallToolSpecJson()
  return {
    name: spec.name,
    label: 'Morphize Memory Recall',
    description: `${spec.description}\n\nArgument schema note: ${spec.parameterDescription}`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: {
          type: 'string',
          enum: ['search', 'by_id', 'range', 'retired_frames'],
          description: 'Retrieval mode (defaults to search).',
        },
        query: {
          type: 'string',
          description: 'Lexical search query for search mode (supports English and CJK).',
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
          description: 'Opaque pagination cursor from a previous recall result.',
        },
        include_resident: {
          type: 'boolean',
          description: 'Include items currently resident in Context (default false).',
        },
      },
    },
    async execute(_toolCallId, params) {
      const contextId = resolveContextId(ctx.sessionId, ctx.sessionKey)
      const page = await getEngine().executeRecall(contextId, {
        mode: typeof params.mode === 'string' ? params.mode : undefined,
        query: typeof params.query === 'string' ? params.query : undefined,
        ids: Array.isArray(params.ids)
          ? params.ids.filter((item): item is string => typeof item === 'string')
          : undefined,
        fromSeq: typeof params.from_seq === 'number' ? params.from_seq : undefined,
        toSeq: typeof params.to_seq === 'number' ? params.to_seq : undefined,
        limit: typeof params.limit === 'number' ? params.limit : undefined,
        cursor: typeof params.cursor === 'string' ? params.cursor : undefined,
        includeResident:
          typeof params.include_resident === 'boolean' ? params.include_resident : undefined,
      })
      return {
        content: [{ type: 'text', text: page.renderedSexpr }],
        details: page,
      }
    },
  }
}
