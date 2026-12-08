import { createMorphizeCommand } from './command.js'
import { resolveMorphizeConfig, type MorphizeOpenClawConfig } from './config.js'
import { MorphizeOpenClawEngine, resolveContextId } from './engine.js'
import type {
  BeforeToolCallContext,
  BeforeToolCallEvent,
  OpenClawPluginApi,
  OpenClawPluginDefinition,
} from './openclaw-types.js'
import { createContextTxTool, createRecallTool } from './tools.js'

export { MorphizeOpenClawEngine, resolveContextId } from './engine.js'
export {
  computeBudgetOptions,
  parseMemoryLimitSpec,
  resolveDbPath,
  resolveMorphizeConfig,
  type MorphizeOpenClawConfig,
} from './config.js'
export {
  MORPHIZE_SNAPSHOT_MARKER,
  MORPHIZE_SNAPSHOT_META_KEY,
  createSnapshotMessage,
  extractCurrentTurnTail,
  extractMessageText,
  isMorphizeSnapshotMessage,
  normalizeMessagesForIngest,
  normalizeSingleMessage,
  parseJsonlTranscriptMessages,
} from './messages.js'
export type * from './openclaw-types.js'

function isCliMetadataRegistration(api: OpenClawPluginApi): boolean {
  if (api.registrationMode === 'cli-metadata') return true
  return api.runtime?.registrationMode === 'cli-metadata'
}

export const morphizePlugin: OpenClawPluginDefinition = {
  id: 'morphize',
  name: 'Morphize Structured Context Engine',
  description:
    'Transactional S-Expression Context (Inbox/Mind + critical gate) and SQLite FTS5 Memory (Archive recall) for OpenClaw.',
  kind: 'context-engine',
  configSchema: {
    parse(value: unknown): MorphizeOpenClawConfig {
      return resolveMorphizeConfig(value)
    },
  },
  register(api: OpenClawPluginApi): void {
    if (isCliMetadataRegistration(api)) {
      return
    }

    const config = resolveMorphizeConfig(api.pluginConfig)
    let sharedEngine: MorphizeOpenClawEngine | null = null
    const getEngine = (): MorphizeOpenClawEngine => {
      if (!sharedEngine) {
        sharedEngine = new MorphizeOpenClawEngine(config)
      }
      return sharedEngine
    }

    api.registerContextEngine('morphize', () => getEngine())

    api.registerTool((ctx) => createContextTxTool(getEngine, ctx), {
      name: 'context_tx',
    })
    api.registerTool((ctx) => createRecallTool(getEngine, ctx), {
      name: 'recall',
    })

    api.on(
      'before_tool_call',
      (event: BeforeToolCallEvent, ctx: BeforeToolCallContext) => {
        if (!sharedEngine) return undefined
        const contextId =
          ctx?.sessionId?.trim() || ctx?.sessionKey?.trim() || undefined
        return sharedEngine.checkBeforeToolCall(contextId, event.toolName)
      },
      { priority: 100 },
    )

    api.on('before_reset', (_event: unknown, ctx: { sessionId?: string; sessionKey?: string }) => {
      if (!sharedEngine) return
      const id = ctx?.sessionId?.trim() || ctx?.sessionKey?.trim()
      sharedEngine.clearSessionEphemeralState(id)
    })

    api.on('session_end', async (event: { reason?: string; sessionId?: string; sessionKey?: string }) => {
      if (!sharedEngine) return
      const id = event?.sessionId?.trim() || event?.sessionKey?.trim()
      sharedEngine.clearSessionEphemeralState(id)
    })

    api.registerCommand(createMorphizeCommand(getEngine))

    api.logger?.info?.(
      `[morphize] Registered OpenClaw contextEngine ("morphize", dbPath=${config.dbPath})`,
    )
  },
}

export default morphizePlugin
