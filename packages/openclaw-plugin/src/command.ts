import { resolveContextId, type MorphizeOpenClawEngine } from './engine.js'
import type { OpenClawCommandDefinition } from './openclaw-types.js'

function formatHelpText(): string {
  return [
    'Usage: /morphize [status | <limit> | auto | inspect | recall <query> | help]',
    'Examples:',
    '  /morphize status          Show Mind version, Inbox usage, and token pressure',
    '  /morphize 64k             Set session hard token limit to 64,000',
    '  /morphize auto            Reset session hard token limit to host/model budget',
    '  /morphize inspect         List active and protected Mind frames',
    '  /morphize recall RBAC     Search archived Memory via FTS5',
  ].join('\n')
}

export function createMorphizeCommand(
  getEngine: () => MorphizeOpenClawEngine,
): OpenClawCommandDefinition {
  return {
    name: 'morphize',
    description: 'Inspect and control Morphize Context & Memory limits for the current session.',
    acceptsArgs: true,
    async handler(ctx) {
      const raw = (ctx.args ?? '').trim()
      const [subcommandRaw, ...rest] = raw.split(/\s+/).filter(Boolean)
      const subcommand = (subcommandRaw ?? 'status').toLowerCase()

      if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
        return { text: formatHelpText() }
      }

      const contextId = resolveContextId(ctx.sessionId, ctx.sessionKey)
      const engine = getEngine()

      if (subcommand === 'status') {
        const { inspection, pressure, gate } = await engine.getStatus(contextId)
        const modeLabel =
          inspection.hardTokenLimit != null
            ? `${inspection.hardTokenLimit.toLocaleString()} (override)`
            : 'auto'
        return {
          text: [
            `Morphize [${inspection.contextId}]`,
            `- Mind: v${inspection.mindVersion} | ${inspection.activeFrames} active (${inspection.protectedCount} protected), ${inspection.retiredFrames} retired`,
            `- Inbox: ${pressure.activeObservations} active (${inspection.retiredObservations} retired in Archive)`,
            `- Pressure: ${pressure.level} (${pressure.estimatedTokens.toLocaleString()} / ${pressure.hardLimit.toLocaleString()} tokens, mode: ${modeLabel})`,
            `- Critical gate: ${gate?.active ? `ACTIVE (${gate.maintenanceTxUsed} tx used)` : 'inactive'}`,
          ].join('\n'),
        }
      }

      if (subcommand === 'inspect') {
        const inspection = await engine.inspectSession(contextId)
        const lines = [
          `Morphize Mind (${inspection.contextId}) — v${inspection.mindVersion}, hash ${inspection.stateHash.slice(0, 12)}`,
        ]
        if (inspection.frames.length === 0) {
          lines.push('No Mind frames yet.')
        } else {
          for (const frame of inspection.frames) {
            const flags = [
              frame.protected ? 'protected' : null,
              frame.retired ? 'retired' : null,
              frame.retiring ? 'retiring' : null,
            ]
              .filter(Boolean)
              .join(',')
            const badge = flags ? ` [${flags}]` : ''
            lines.push(`- ${frame.id}${badge} (r${frame.revision}): ${frame.body}`)
          }
        }
        return { text: lines.join('\n') }
      }

      if (subcommand === 'recall') {
        const query = rest.join(' ').trim()
        if (!query) {
          return { text: 'Usage: /morphize recall <query>' }
        }
        const page = await engine.executeRecall(contextId, {
          mode: 'search',
          query,
          limit: 10,
        })
        if (page.hits.length === 0) {
          return { text: `No Memory hits for "${query}".` }
        }
        return {
          text: page.hits
            .map((hit) => `- [${hit.itemId}${hit.refAlias ? ` ${hit.refAlias}` : ''}] (turn ${hit.turn}): ${hit.preview}`)
            .join('\n'),
        }
      }

      // Treat any other single token (e.g. "64k", "auto", "32768") as a hard limit spec.
      try {
        const updated = await engine.setHardLimit(contextId, raw)
        return {
          text:
            updated === null
              ? `Morphize token limit reset to auto for ${contextId}.`
              : `Morphize token limit set to ${updated.toLocaleString()} for ${contextId}.`,
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { text: `${msg}\n\n${formatHelpText()}` }
      }
    },
  }
}
