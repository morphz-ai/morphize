import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { MorphizeEngine } from '@morphize/core'
import * as MorphizePlugin from '../lib/index.js'

function extractTextContent(content) {
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text.trim())
    .filter((text) => text.length > 0)
    .join('\n')
}

class MockScriptedAdapter extends LlmAdapter {
  constructor(scriptFn, modelInfo = {}) {
    super()
    this.scriptFn = scriptFn
    this.modelInfo = {
      contextWindow: modelInfo.contextWindow ?? 128_000,
      defaultMaxTokens: modelInfo.defaultMaxTokens ?? 4096,
    }
    this.requests = []
    this.callIndex = 0
  }

  providerInfo(provider) {
    return { id: provider, name: 'Mock Provider' }
  }

  async listModels(provider) {
    return [{ provider, id: 'mock-model', name: 'Mock Model' }]
  }

  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: this.modelInfo.contextWindow },
      defaultMaxTokens: this.modelInfo.defaultMaxTokens,
    }
  }

  async *stream(options) {
    this.requests.push(options)
    const stepIdx = this.callIndex++
    const scripted = this.scriptFn(stepIdx, options)

    if (scripted.toolCalls && scripted.toolCalls.length > 0) {
      let blockIdx = 0
      for (const tc of scripted.toolCalls) {
        const argsJson = JSON.stringify(tc.args)
        yield { type: 'block-start', index: blockIdx, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: blockIdx,
          block: {
            type: 'tool-call',
            id: tc.id,
            name: tc.name,
            arguments: argsJson,
          },
        }
        blockIdx++
      }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    const text = scripted.text ?? 'ok'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function bootTestHarness(dir, scriptFn, pluginConfig = {}, modelInfo = {}) {
  const ctx = new Context()
  const dbPath = join(dir, 'morphize.db')
  const adapter = new MockScriptedAdapter(scriptFn, modelInfo)
  ctx.on('agent/error', ({ error }) => {
    throw error
  })

  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(MorphizePlugin, { dbPath, ...pluginConfig })

  return { ctx, adapter, dbPath }
}

test('@morphize/dsh projects Inbox-First Context, preserves One-Shot Continuation, shrinks surface across turns, and recalls CJK/English retired items', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-int-'))
  let harness
  try {
    harness = await bootTestHarness(dir, (callIdx) => {
      switch (callIdx) {
        case 0:
          // Turn 1 Step 1: evolve Mind with f1 derived from @e1
          return {
            toolCalls: [
              {
                id: 'tc-1',
                name: 'context_tx',
                args: {
                  tx: '(context-tx (base-version 0) (derive f1 (from @e1) (fact "Project Apollo requires strict 权限 & rollback")))',
                },
              },
            ],
          }
        case 1:
          // Turn 1 Step 2 (after One-Shot Continuation): final reply
          return { text: 'Noted Project Apollo in Mind f1.' }
        case 2:
          // Turn 2 Step 1: retire @e1 now that f1 captures it
          return {
            toolCalls: [
              {
                id: 'tc-2',
                name: 'context_tx',
                args: {
                  tx: '(context-tx (base-version 1) (reason "absorbed into f1") (retire @e1))',
                },
              },
            ],
          }
        case 3:
          // Turn 2 Step 2: finish turn 2
          return { text: 'Retired raw e1.' }
        case 4:
          // Turn 3 Step 1: recall retired e1 by Chinese keyword "权限"
          return {
            toolCalls: [
              {
                id: 'tc-3',
                name: 'recall',
                args: { mode: 'search', query: '权限' },
              },
            ],
          }
        case 5:
          // Turn 3 Step 2: finish turn 3
          return { text: 'Recalled original requirement for Apollo.' }
        default:
          return { text: 'unexpected step' }
      }
    })

    const { ctx, adapter, dbPath } = harness
    const handle = await ctx.agents.create({
      sessionId: 'sess-morphize-int',
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })
    const { agent } = handle

    // --- Turn 1 ---
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Turn 1: Project Apollo must enforce 权限 and fast 回滚.' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    // Call 0 (Turn 1 Step 1): [system, user(morphize-context rev=0), user(U1)]
    const req0 = adapter.requests[0]
    assert.equal(req0.messages.length, 3)
    assert.equal(req0.messages[0].role, 'system')
    assert.match(extractTextContent(req0.messages[0].content), /morphize-protocol/)
    assert.equal(req0.messages[1].role, 'user')
    assert.equal(req0.messages[1].source.kind, 'morphize-context')
    const ctx0Text = extractTextContent(req0.messages[1].content)
    assert.match(ctx0Text, /\(rev 0\)/)
    assert.match(ctx0Text, /current-turn-below/)
    assert.doesNotMatch(ctx0Text, /Turn 1: Project Apollo/)
    assert.equal(req0.messages[2].role, 'user')
    assert.match(extractTextContent(req0.messages[2].content), /Turn 1: Project Apollo/)

    // Call 1 (Turn 1 Step 2): standalone context_tx immediately triggers re-projection to [system, Context(rev=1)]!
    const req1 = adapter.requests[1]
    assert.equal(req1.messages.length, 2)
    assert.equal(req1.messages[1].source.kind, 'morphize-context')
    const ctx1Text = extractTextContent(req1.messages[1].content)
    assert.match(ctx1Text, /\(rev 1\)/)
    assert.match(ctx1Text, /Project Apollo requires strict 权限 & rollback/)
    assert.match(ctx1Text, /Turn 1: Project Apollo must enforce 权限 and fast 回滚\./)

    // --- Turn 2 ---
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Turn 2: Please retire @e1.' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    // Call 2 (Turn 2 Step 1): surface shadowed Turn 1 into single Context user message!
    const req2 = adapter.requests[2]
    assert.equal(req2.messages.length, 3, 'Turn 2 entry must collapse history into [system, user(Context), user(U2)]')
    assert.equal(req2.messages[0].role, 'system')
    assert.equal(req2.messages[1].role, 'user')
    assert.equal(req2.messages[1].source.kind, 'morphize-context')
    const ctx2Text = extractTextContent(req2.messages[1].content)
    assert.match(ctx2Text, /\(rev 1\)/)
    assert.match(ctx2Text, /Project Apollo requires strict 权限 & rollback/)
    assert.equal(req2.messages[2].role, 'user')
    assert.match(extractTextContent(req2.messages[2].content), /Turn 2: Please retire @e1/)

    // --- Turn 3 ---
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Turn 3: Search archived 权限 details.' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    const req4 = adapter.requests[4]
    assert.equal(req4.messages.length, 3)
    const ctx4Text = extractTextContent(req4.messages[1].content)
    assert.match(ctx4Text, /\(rev 2\)/)
    // @e1 must be gone from inbox after retirement
    assert.doesNotMatch(ctx4Text, /\(ref @e1\)/)
    assert.match(ctx4Text, /recall-hint/)

    // Call 5 (Turn 3 Step 2): recall result returned retired @e1!
    const req5 = adapter.requests[5]
    assert.equal(req5.messages.length, 5)
    assert.equal(req5.messages[4].role, 'tool')
    const recallToolText = extractTextContent(req5.messages[4].content)
    assert.match(recallToolText, /\(id obs-1\)/)
    assert.match(recallToolText, /\(retired true\)/)

    // Verify human append transcript still preserves every human user & assistant turn untouched!
    const allEvents = await agent.session.readEvents()
    const appendMsgs = allEvents.filter((ev) => isAppendSurfaceEvent(ev))
    const humanPrompts = appendMsgs.filter(
      (ev) => ev.type === 'user/message' && ev.data.source.kind === 'user',
    )
    assert.equal(humanPrompts.length, 3)

    // Dispose agent & Cordis context cleanly before inspecting SQLite
    await handle.dispose()
    await ctx.fiber.dispose()

    // Verify zero duplicate observation ingestion in morphize.db
    const checkEngine = await MorphizeEngine.open(dbPath)
    const inspection = await checkEngine.inspect('sess-morphize-int')
    assert.equal(inspection.mindVersion, 2)
    assert.equal(inspection.activeFrames, 1)
    // Exactly 5 observations: U1, A1, U2, A2, U3 (context_tx & recall tool calls skipped; no U1/U2/U3 duplicates!)
    assert.equal(inspection.totalObservations, 5)
    await checkEngine.close()
  } finally {
    if (harness) {
      await harness.ctx.fiber.dispose().catch(() => {})
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('@morphize/dsh filters host-injected context messages from Inbox ingestion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-filter-'))
  let harness
  try {
    harness = await bootTestHarness(dir, (callIdx) => {
      if (callIdx === 0) {
        return { text: 'First reply from assistant.' }
      }
      return { text: 'Second reply from assistant.' }
    })

    const { ctx, adapter, dbPath } = harness

    // Simulate host-injected user/message snapshots inside Turn 1 Step 1 (after MorphizePlugin's next()).
    ctx.on('agent/pre-step', async ({ turn, step, signal }, next) => {
      const decision = await next()
      if (decision.kind === 'reject' || signal.aborted || turn !== 1 || step !== 1) {
        return decision
      }
      const injectedKinds = [
        { kind: 'runtime-context', text: 'RUNTIME_CONTEXT_NOISE' },
        { kind: 'skill-catalog', text: 'SKILL_CATALOG_NOISE' },
        { kind: 'time-context', text: 'TIME_CONTEXT_NOISE' },
        { kind: 'agent-instructions', text: 'AGENT_INSTRUCTIONS_NOISE' },
      ]
      const injectedMessages = injectedKinds.map(({ kind, text }) =>
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind },
        }),
      )
      return {
        ...decision,
        messages: [...decision.messages, ...injectedMessages],
      }
    })

    const handle = await ctx.agents.create({
      sessionId: 'sess-morphize-filter',
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })
    const { agent } = handle

    // --- Turn 1 ---
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Turn 1: Real user prompt A.' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    // --- Turn 2 ---
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Turn 2: Real user prompt B.' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    const req1 = adapter.requests[1]
    assert.equal(req1.messages.length, 3)
    assert.equal(req1.messages[1].source.kind, 'morphize-context')
    const ctxText = extractTextContent(req1.messages[1].content)
    assert.match(ctxText, /Turn 1: Real user prompt A\./)
    assert.match(ctxText, /First reply from assistant\./)
    assert.doesNotMatch(ctxText, /RUNTIME_CONTEXT_NOISE/)
    assert.doesNotMatch(ctxText, /SKILL_CATALOG_NOISE/)
    assert.doesNotMatch(ctxText, /TIME_CONTEXT_NOISE/)
    assert.doesNotMatch(ctxText, /AGENT_INSTRUCTIONS_NOISE/)

    await handle.dispose()
    await ctx.fiber.dispose()

    const checkEngine = await MorphizeEngine.open(dbPath)
    const inspection = await checkEngine.inspect('sess-morphize-filter')
    // Only U1, A1, U2 = 3 real observations; all four host-injected snapshots skipped.
    assert.equal(inspection.totalObservations, 3)
    await checkEngine.close()
  } finally {
    if (harness) {
      await harness.ctx.fiber.dispose().catch(() => {})
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('@morphize/dsh enforces critical-maintenance tool gate via tools/pre-execute while preserving tool schemas, then unlocks after context_tx', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-gate-'))
  let harness
  let shellCallCount = 0
  try {
    harness = await bootTestHarness(
      dir,
      (callIdx) => {
        switch (callIdx) {
          case 0:
            // Turn 1 Step 1: reply normally so Turn 1 big message lands in inbox
            return { text: 'Turn 1 acknowledged.' }
          case 1:
            // Turn 2 Step 1 (under critical-maintenance gate): model attempts external tool mock_shell -> MUST BE DENIED!
            return {
              toolCalls: [
                {
                  id: 'tc-shell-blocked',
                  name: 'mock_shell',
                  args: { cmd: 'ls -la' },
                },
              ],
            }
          case 2:
            // Turn 2 Step 2: model sees denial & critical-maintenance directive, calls context_tx to derive f1 and retire @e1
            return {
              toolCalls: [
                {
                  id: 'tc-maint',
                  name: 'context_tx',
                  args: {
                    tx: '(context-tx (base-version 0) (reason "release critical pressure") (derive f1 (from @e1) (fact "Heavy payload condensed")) (retire @e1))',
                  },
                },
              ],
            }
          case 3:
            // Turn 2 Step 3: gate is now released; model retries mock_shell -> MUST SUCCEED!
            return {
              toolCalls: [
                {
                  id: 'tc-shell-allowed',
                  name: 'mock_shell',
                  args: { cmd: 'ls -la' },
                },
              ],
            }
          case 4:
            // Turn 2 Step 4: final answer
            return { text: 'Maintenance finished and shell executed.' }
          default:
            return { text: 'unexpected step' }
        }
      },
      {
        tokenBudget: 450,
        softTokenLimit: 240,
        maintenanceReserveTokens: 150,
        maxMaintenanceTxPerTurn: 4,
      },
    )

    const { ctx, adapter } = harness

    // Register a simulated external tool before creating agent.
    ctx.tools.register(
      defineTool({
        name: 'mock_shell',
        description: 'Simulated external shell tool',
        environment: 'independent',
        parameters: {
          cmd: { type: 'string', required: true },
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: String(value.stdout ?? '') }],
        },
        execute: async (args) => {
          shellCallCount += 1
          return { stdout: `ran: ${args.cmd}` }
        },
      }),
    )

    const handle = await ctx.agents.create({
      sessionId: 'sess-morphize-gate',
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })
    const { agent } = handle

    // Turn 1: send a large observation so Turn 2 enters critical-maintenance (critical_limit = 300 tokens).
    const heavyPayload = 'critical-pressure-segment '.repeat(45)
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: `Turn 1 heavy input: ${heavyPayload}` }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()
    assert.equal(shellCallCount, 0)

    // Turn 2: triggers critical pressure -> mock_shell denied -> context_tx -> gate released -> mock_shell allowed.
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Run ls -la now.' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    // Request 1 (Turn 2 Step 1) must advertise critical-maintenance directive AND still list mock_shell schema (KV cache stability)
    const reqTurn2Step1 = adapter.requests[1]
    assert.match(extractTextContent(reqTurn2Step1.messages[1].content), /\(pressure critical\)/)
    assert.match(extractTextContent(reqTurn2Step1.messages[1].content), /\(phase critical-maintenance\)/)
    const toolNamesStep1 = (reqTurn2Step1.tools ?? []).map((t) => t.name).sort()
    assert.ok(toolNamesStep1.includes('mock_shell'))
    assert.ok(toolNamesStep1.includes('context_tx'))

    // Request 2 (Turn 2 Step 2) receives tool_result denial from MorphizeMaintenanceGate without executing mock_shell
    const reqTurn2Step2 = adapter.requests[2]
    const blockedToolMsg = reqTurn2Step2.messages.find((m) => m.role === 'tool')
    assert.ok(blockedToolMsg)
    assert.equal(blockedToolMsg.isError, true)
    assert.match(extractTextContent(blockedToolMsg.content), /TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE/)
    const toolNamesStep2 = (reqTurn2Step2.tools ?? []).map((t) => t.name).sort()
    assert.deepEqual(toolNamesStep2, toolNamesStep1, 'tool schemas must stay identical across steps')

    // Request 3 (Turn 2 Step 3) is immediately re-projected after context_tx with released capacity
    const reqTurn2Step3 = adapter.requests[3]
    assert.equal(reqTurn2Step3.messages.length, 2)
    const ctxTurn2Step3 = extractTextContent(reqTurn2Step3.messages[1].content)
    assert.match(ctxTurn2Step3, /\(rev 1\)/)
    assert.match(ctxTurn2Step3, /\(pressure (?:normal|notice)\)/)
    assert.doesNotMatch(ctxTurn2Step3, /critical-maintenance/)
    assert.doesNotMatch(ctxTurn2Step3, /maintenance-status/)

    // Request 4 (Turn 2 Step 4) sees actual mock_shell execution output after gate release
    const reqTurn2Step4 = adapter.requests[4]
    const allowedToolMsgs = reqTurn2Step4.messages.filter((m) => m.role === 'tool')
    const allowedToolMsg = allowedToolMsgs[allowedToolMsgs.length - 1]
    assert.equal(allowedToolMsg.isError, false)
    assert.match(extractTextContent(allowedToolMsg.content), /ran: ls -la/)

    assert.equal(shellCallCount, 1, 'mock_shell must run exactly once after gate release')

    await handle.dispose()
    await ctx.fiber.dispose()
  } finally {
    if (harness) {
      await harness.ctx.fiber.dispose().catch(() => {})
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('@morphize/dsh dynamically derives budget from 1M model contextWindow without triggering premature maintenance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-1m-'))
  let harness
  try {
    harness = await bootTestHarness(
      dir,
      (callIdx) => ({ text: `Reply ${callIdx}` }),
      {},
      { contextWindow: 1_000_000, defaultMaxTokens: 64_000 },
    )
    const { ctx, adapter } = harness
    const handle = await ctx.agents.create({
      sessionId: 'sess-morphize-1m',
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })
    const { agent } = handle

    // Even a large 40k-token observation (~160k chars) must remain normal pressure on a 1M model.
    const bigPayload = '1M-window-observation-segment '.repeat(1_500)
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: bigPayload }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Follow-up turn on 1M model.' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    const reqTurn2 = adapter.requests[1]
    const ctxText = extractTextContent(reqTurn2.messages[1].content)
    assert.match(ctxText, /\(budget-tokens 936000\)/)
    assert.match(ctxText, /\(soft-limit 702000\)/)
    assert.match(ctxText, /\(critical-limit 819000\)/)
    assert.match(ctxText, /\(pressure normal\)/)
    assert.doesNotMatch(ctxText, /critical-maintenance/)

    await handle.dispose()
    await ctx.fiber.dispose()
  } finally {
    if (harness) {
      await harness.ctx.fiber.dispose().catch(() => {})
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('@morphize/dsh executes multi-batch maintenance cleanly without synthetic candidates or maintenance-status headers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-multibatch-'))
  let harness
  let shellCallCount = 0
  try {
    harness = await bootTestHarness(
      dir,
      (callIdx) => {
        switch (callIdx) {
          case 0:
            return { text: 'Ack 1' }
          case 1:
            return { text: 'Ack 2' }
          case 2:
            return {
              toolCalls: [
                {
                  id: 'tc-shell-blocked-mb',
                  name: 'mock_shell',
                  args: { cmd: 'pwd' },
                },
              ],
            }
          case 3:
            return {
              toolCalls: [
                {
                  id: 'tc-ctx-batch-1',
                  name: 'context_tx',
                  args: {
                    tx: '(context-tx (base-version 0) (reason "batch 1 retire oldest") (derive f-1 (from @e1) "Alpha summarized") (retire @e1))',
                  },
                },
              ],
            }
          case 4:
            return {
              toolCalls: [
                {
                  id: 'tc-ctx-batch-2',
                  name: 'context_tx',
                  args: {
                    tx: '(context-tx (base-version 1) (reason "batch 2 retire second heavy") (derive f-2 (from @e3) "Beta summarized") (retire @e3))',
                  },
                },
              ],
            }
          case 5:
            return {
              toolCalls: [
                {
                  id: 'tc-shell-allowed-mb',
                  name: 'mock_shell',
                  args: { cmd: 'pwd' },
                },
              ],
            }
          case 6:
            return { text: 'Multi-batch maintenance released and pwd ran.' }
          default:
            return { text: 'unexpected step' }
        }
      },
      {
        tokenBudget: 650,
        softTokenLimit: 350,
        maintenanceReserveTokens: 150,
        maxMaintenanceTxPerTurn: 4,
      },
    )

    const { ctx, adapter } = harness

    ctx.tools.register(
      defineTool({
        name: 'mock_shell',
        description: 'Simulated external shell tool',
        environment: 'independent',
        parameters: {
          cmd: { type: 'string', required: true },
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: String(value.stdout ?? '') }],
        },
        execute: async (args) => {
          shellCallCount += 1
          return { stdout: `ran: ${args.cmd}` }
        },
      }),
    )

    const handle = await ctx.agents.create({
      sessionId: 'sess-morphize-multibatch',
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })
    const { agent } = handle

    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: `Turn 1 heavy: ${'alpha-heavy-payload '.repeat(75)}` }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: `Turn 2 heavy: ${'beta-heavy-payload '.repeat(95)}` }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Run pwd now.' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    // Request 3 (Turn 3 Step 2) receives neutral phase rejection matching Morphz
    const reqDenied = adapter.requests[3]
    const deniedToolMsg = reqDenied.messages.find((m) => m.role === 'tool')
    assert.ok(deniedToolMsg)
    assert.equal(deniedToolMsg.isError, true)
    const deniedText = extractTextContent(deniedToolMsg.content)
    assert.match(deniedText, /TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE/)
    assert.doesNotMatch(deniedText, /next-candidates/)
    assert.doesNotMatch(deniedText, /Unretired range/)

    // Request 4 (Turn 3 Step 3) is immediately re-projected after batch 1 context_tx:
    // @e1 is retired, f-1 is in Mind, still critical, and remaining @e3 + Run pwd now. appear naturally in Inbox!
    const reqBatch1 = adapter.requests[4]
    assert.equal(reqBatch1.messages.length, 2)
    const batch1CtxText = extractTextContent(reqBatch1.messages[1].content)
    assert.match(batch1CtxText, /\(rev 1\)/)
    assert.match(batch1CtxText, /Alpha summarized/)
    assert.doesNotMatch(batch1CtxText, /\(ref @e1\)/)
    assert.match(batch1CtxText, /\(pressure critical\)/)
    assert.match(batch1CtxText, /\(phase critical-maintenance\)/)
    assert.match(batch1CtxText, /\(ref @e3\)/)
    assert.match(batch1CtxText, /Run pwd now\./)
    assert.doesNotMatch(batch1CtxText, /maintenance-status/)
    assert.doesNotMatch(batch1CtxText, /next-candidates/)

    // Request 5 (Turn 3 Step 4) is immediately re-projected after batch 2 context_tx:
    // pressure is now normal and critical-maintenance is cleared.
    const reqBatch2 = adapter.requests[5]
    assert.equal(reqBatch2.messages.length, 2)
    const batch2CtxText = extractTextContent(reqBatch2.messages[1].content)
    assert.match(batch2CtxText, /\(rev 2\)/)
    assert.match(batch2CtxText, /Beta summarized/)
    assert.match(batch2CtxText, /\(pressure normal\)/)
    assert.doesNotMatch(batch2CtxText, /critical-maintenance/)
    assert.match(batch2CtxText, /Run pwd now\./)

    // Request 6 (Turn 3 Step 5) sees mock_shell output after release
    const reqAllowed = adapter.requests[6]
    const allowedMsgs = reqAllowed.messages.filter((m) => m.role === 'tool')
    const allowedMsg = allowedMsgs[allowedMsgs.length - 1]
    assert.equal(allowedMsg.isError, false)
    assert.match(extractTextContent(allowedMsg.content), /ran: pwd/)
    assert.equal(shellCallCount, 1)

    await handle.dispose()
    await ctx.fiber.dispose()
  } finally {
    if (harness) {
      await harness.ctx.fiber.dispose().catch(() => {})
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

async function bootTestHarnessWithUiHost(
  dir,
  scriptFn,
  pluginConfig = {},
  modelInfo = {},
  hostOptions = {},
) {
  const ctx = new Context()
  const dbPath = join(dir, 'morphize.db')
  const adapter = new MockScriptedAdapter(scriptFn, modelInfo)
  const registeredRoutes = []
  const registeredCommands = new Map()

  ctx.on('agent/error', ({ error }) => {
    throw error
  })

  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)

  ctx.provide('webServer', {
    register(route) {
      registeredRoutes.push(route)
      return () => {
        const idx = registeredRoutes.indexOf(route)
        if (idx !== -1) registeredRoutes.splice(idx, 1)
      }
    },
  })

  if (hostOptions.connection !== null) {
    ctx.provide(
      'connection',
      hostOptions.connection ?? {
        requestRejection: () => undefined,
      },
    )
  }

  ctx.provide('commands', {
    register(def) {
      registeredCommands.set(def.name, def)
      return () => {
        registeredCommands.delete(def.name)
      }
    },
  })

  await ctx.plugin(MorphizePlugin, { dbPath, ...pluginConfig })

  return { ctx, adapter, dbPath, registeredRoutes, registeredCommands }
}

test('@morphize/dsh dynamically overrides Hard Limit per session, releases gate when raised, and resets to Auto', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-hardlimit-'))
  let harness
  let shellCallCount = 0
  try {
    harness = await bootTestHarnessWithUiHost(
      dir,
      (callIdx) => {
        switch (callIdx) {
          case 0:
            return { text: 'Initial message ingested.' }
          case 1:
            return {
              toolCalls: [
                { id: 'tc-blocked-shell', name: 'mock_shell', args: { cmd: 'date' } },
              ],
            }
          case 2:
            return { text: 'Caught denial and stopped turn cleanly.' }
          case 3:
            return {
              toolCalls: [
                { id: 'tc-allowed-shell', name: 'mock_shell', args: { cmd: 'date' } },
              ],
            }
          case 4:
            return { text: 'Shell succeeded after raising Hard Limit.' }
          case 5:
            return { text: 'Auto limit restored.' }
          default:
            return { text: 'ok' }
        }
      },
      {},
      { contextWindow: 128_000, defaultMaxTokens: 4096 },
    )

    const { ctx, adapter, registeredRoutes } = harness
    assert.equal(registeredRoutes.length, 1)
    const morphizeRoute = registeredRoutes[0]

    ctx.tools.register(
      defineTool({
        name: 'mock_shell',
        description: 'Simulated shell',
        environment: 'independent',
        parameters: { cmd: { type: 'string', required: true } },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: String(value.stdout ?? '') }],
        },
        execute: async (args) => {
          shellCallCount += 1
          return { stdout: `ok:${args.cmd}` }
        },
      }),
    )

    const handle = await ctx.agents.create({
      sessionId: 'sess-hardlimit',
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })
    const { agent } = handle

    // Seed a medium payload (~3k chars -> ~800 tokens), easily normal at 128k default.
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'memory-limit-seed '.repeat(140) }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    // Lower session hard limit to 2048 via HTTP POST /api/morphize/limit -> Turn 2 hits critical gate!
    const server = createServer(async (req, res) => {
      await morphizeRoute.handler(req, res)
    })
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const setLowResp = await fetch(`${baseUrl}/api/morphize/limit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-hardlimit', hardTokenLimit: 2048 }),
      })
      assert.equal(setLowResp.status, 200)
      const lowState = await setLowResp.json()
      assert.equal(lowState.budget.sessionHardTokenLimit, 2048)
      assert.equal(lowState.budget.effectiveHardLimit, 2048)

      // Turn 2: total crosses critical limit (1792 tokens) so mock_shell is denied.
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'overflow-trigger '.repeat(350) }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
      assert.equal(shellCallCount, 0)
      const turn2Req = adapter.requests[1]
      assert.match(extractTextContent(turn2Req.messages[1].content), /\(budget-tokens 2048\)/)
      assert.match(extractTextContent(turn2Req.messages[1].content), /\(pressure critical\)/)

      // Raise hard limit to 64000 via POST /api/morphize/limit -> releases gate and unlocks tool on next turn.
      const setHighResp = await fetch(`${baseUrl}/api/morphize/limit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-hardlimit', hardTokenLimit: 64_000 }),
      })
      assert.equal(setHighResp.status, 200)
      const highState = await setHighResp.json()
      assert.equal(highState.budget.effectiveHardLimit, 64_000)
      assert.equal(highState.pressure.level, 'normal')

      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Run date now' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
      assert.equal(shellCallCount, 1)

      // Reset to Auto (null) -> reverts to physicalPromptLimit = 128000 - 4096 = 123904.
      const resetResp = await fetch(`${baseUrl}/api/morphize/limit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-hardlimit', hardTokenLimit: null }),
      })
      assert.equal(resetResp.status, 200)
      const resetState = await resetResp.json()
      assert.equal(resetState.budget.sessionHardTokenLimit, null)
      assert.equal(resetState.budget.effectiveHardLimit, 123904)

      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Verify auto limit on turn' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
      const lastReq = adapter.requests[adapter.requests.length - 1]
      assert.match(extractTextContent(lastReq.messages[1].content), /\(budget-tokens 123904\)/)
    } finally {
      server.close()
    }

    await handle.dispose()
    await ctx.fiber.dispose()
  } finally {
    if (harness) {
      await harness.ctx.fiber.dispose().catch(() => {})
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('@morphize/dsh HTTP API + SSE endpoints support state, keyset observations, recall, validation, and live events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-http-'))
  let harness
  try {
    harness = await bootTestHarnessWithUiHost(dir, (callIdx) => {
      if (callIdx === 0) {
        return {
          toolCalls: [
            {
              id: 'tc-http-1',
              name: 'context_tx',
              args: {
                tx: '(context-tx (base-version 0) (reason "archive initial observation") (derive f-1 (from @e1) (fact "HTTP UI 记忆架构验证")) (checkpoint cp-1) (retire @e1))',
              },
            },
          ],
        }
      }
      if (callIdx === 1) {
        return { text: 'Committed f-1 and retired @e1.' }
      }
      return { text: `Reply ${callIdx}` }
    })

    const { ctx, registeredRoutes } = harness
    const morphizeRoute = registeredRoutes[0]
    assert.ok(morphizeRoute)
    assert.equal(morphizeRoute.path, '/api/morphize')
    assert.equal(morphizeRoute.auth, 'required')

    const handle = await ctx.agents.create({
      sessionId: 'sess-http-ui',
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })
    const { agent } = handle

    // Turn 1 retires @e1 into f-1; Turns 2 & 3 add more active observations for pagination tests.
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: '记录第一条关键历史记忆: Apollo-Blue' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Second observation for keyset pagination' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Third observation for keyset pagination' }],
        source: { kind: 'user' },
      }),
    )
    await agent.whenIdle()

    const server = createServer(async (req, res) => {
      await morphizeRoute.handler(req, res)
    })
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const sseAbort = new AbortController()

    try {
      // 1. GET /api/morphize/state (must NOT embed full renderedSexpr)
      const stateRes = await fetch(`${baseUrl}/api/morphize/state?sessionId=sess-http-ui`)
      assert.equal(stateRes.status, 200)
      const stateJson = await stateRes.json()
      assert.equal(stateJson.sessionId, 'sess-http-ui')
      assert.equal('renderedSexpr' in stateJson, false)
      assert.equal(stateJson.inspection.activeFrames, 1)
      assert.equal(stateJson.inspection.frames[0].id, 'f-1')
      assert.deepEqual(stateJson.inspection.checkpoints, [{ id: 'cp-1', createdVersion: 1 }])
      assert.equal(stateJson.inspection.retiredObservations, 1)

      // 1b. GET /api/morphize/context (demand-driven read-only full projection preview)
      const ctxRes = await fetch(`${baseUrl}/api/morphize/context?sessionId=sess-http-ui`)
      assert.equal(ctxRes.status, 200)
      const ctxJson = await ctxRes.json()
      assert.equal(ctxJson.sessionId, 'sess-http-ui')
      assert.match(ctxJson.renderedSexpr, /\(context \(meta/)
      assert.match(ctxJson.renderedSexpr, /\(frame \(id f-1\)/)

      // 2. GET /api/morphize/observations with keyset beforeSeq cursor
      const obsPage1Res = await fetch(
        `${baseUrl}/api/morphize/observations?sessionId=sess-http-ui&limit=2`,
      )
      assert.equal(obsPage1Res.status, 200)
      const obsPage1 = await obsPage1Res.json()
      assert.equal(obsPage1.items.length, 2)
      assert.equal(obsPage1.hasMore, true)
      assert.ok(typeof obsPage1.nextBeforeSeq === 'number')

      const obsPage2Res = await fetch(
        `${baseUrl}/api/morphize/observations?sessionId=sess-http-ui&limit=2&beforeSeq=${obsPage1.nextBeforeSeq}`,
      )
      assert.equal(obsPage2Res.status, 200)
      const obsPage2 = await obsPage2Res.json()
      assert.ok(obsPage2.items.length >= 1)
      assert.ok(obsPage2.items[0].seq < obsPage1.items[1].seq)

      // 3. GET /api/morphize/recall (by_id + search CJK/English + invalid limit rejection on POST /limit)
      const byIdRes = await fetch(
        `${baseUrl}/api/morphize/recall?sessionId=sess-http-ui&mode=by_id&ids=${encodeURIComponent('@e1')}&includeResident=true`,
      )
      assert.equal(byIdRes.status, 200)
      const byIdJson = await byIdRes.json()
      assert.equal(byIdJson.hits.length, 1)
      assert.match(byIdJson.hits[0].preview, /Apollo-Blue/)

      const searchRes = await fetch(
        `${baseUrl}/api/morphize/recall?sessionId=sess-http-ui&mode=search&query=${encodeURIComponent('Apollo-Blue')}`,
      )
      assert.equal(searchRes.status, 200)
      const searchJson = await searchRes.json()
      assert.equal(searchJson.hits.length, 1)

      const badLimitRes = await fetch(`${baseUrl}/api/morphize/limit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-http-ui', hardTokenLimit: 100 }),
      })
      assert.equal(badLimitRes.status, 400)

      // 4. GET /api/morphize/events emits event: morphize-change when POST /limit mutates state
      const sseResponse = await fetch(`${baseUrl}/api/morphize/events?sessionId=sess-http-ui`, {
        signal: sseAbort.signal,
      })
      assert.equal(sseResponse.status, 200)
      const reader = sseResponse.body.getReader()
      const decoder = new TextDecoder()
      let sseBuffer = ''
      const readUntilChange = (async () => {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          sseBuffer += decoder.decode(value, { stream: true })
          if (sseBuffer.includes('event: morphize-change')) {
            return sseBuffer
          }
        }
        return sseBuffer
      })()

      // Give SSE subscription a moment to attach, then mutate hard limit.
      await new Promise((r) => setTimeout(r, 30))
      const updateRes = await fetch(`${baseUrl}/api/morphize/limit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-http-ui', hardTokenLimit: 32768 }),
      })
      assert.equal(updateRes.status, 200)

      const capturedSse = await Promise.race([
        readUntilChange,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for morphize-change SSE event')), 2000),
        ),
      ])
      assert.match(capturedSse, /event: morphize-change/)
      assert.match(capturedSse, /sess-http-ui/)
    } finally {
      sseAbort.abort()
      server.close()
    }

    await handle.dispose()
    await ctx.fiber.dispose()
  } finally {
    if (harness) {
      await harness.ctx.fiber.dispose().catch(() => {})
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('@morphize/dsh registers /context command supporting status, presets, auto reset, and validation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-cmd-'))
  let harness
  try {
    harness = await bootTestHarnessWithUiHost(dir, () => ({ text: 'ok' }))
    const { ctx, registeredCommands } = harness
    const contextCmd = registeredCommands.get('context')
    assert.ok(contextCmd)

    const handle = await ctx.agents.create({
      sessionId: 'sess-context-cmd',
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })

    const invocationBase = { agent: handle.agent }

    const res32k = await contextCmd.handler({ ...invocationBase, rawInput: '32k' })
    assert.equal(res32k.kind, 'success')
    assert.match(res32k.text, /32,000 tokens/)

    const resStatus = await contextCmd.handler({ ...invocationBase, rawInput: '' })
    assert.equal(resStatus.kind, 'success')
    assert.match(resStatus.text, /32,000 \(session override\)/)

    const resAuto = await contextCmd.handler({ ...invocationBase, rawInput: 'auto' })
    assert.equal(resAuto.kind, 'success')
    assert.match(resAuto.text, /reset to Auto/)

    const resInvalid = await contextCmd.handler({ ...invocationBase, rawInput: '100' })
    assert.equal(resInvalid.kind, 'error')
    assert.match(resInvalid.text, /Invalid context limit/)

    await handle.dispose()
    await ctx.fiber.dispose()
  } finally {
    if (harness) {
      await harness.ctx.fiber.dispose().catch(() => {})
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('@morphize/dsh builds valid DSH browser client bundle with slots, right-sidebar tab, and CSS stylesheet', () => {
  const testDir = dirname(fileURLToPath(import.meta.url))
  const clientBundlePath = resolve(testDir, '../lib/client.js')
  const code = readFileSync(clientBundlePath, 'utf8')

  let loadedSpec = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          loadedSpec = spec
        },
      },
    },
  }
  vm.runInNewContext(code, sandbox, { filename: 'lib/client.js' })

  assert.ok(loadedSpec, 'client.js must call window.__ModuleLoader__.load(...)')
  assert.equal(loadedSpec.id, '@morphize/dsh')
  assert.equal(typeof loadedSpec.factory, 'function')
  assert.equal(typeof loadedSpec.meta, 'function')

  const meta = loadedSpec.meta()
  const cssEntry = meta?.stylesheets?.['src/client/morphize.css']
  assert.ok(cssEntry && typeof cssEntry.text === 'function')
  const cssText = cssEntry.text()
  assert.match(cssText, /\.mz-cap-trigger/)
  assert.match(cssText, /\.mz-inspector/)

  const noop = () => {}
  const exported = loadedSpec.factory((id) => {
    if (id === 'react') {
      return {
        useCallback: (fn) => fn,
        useEffect: noop,
        useId: () => 'mz-test-id',
        useLayoutEffect: noop,
        useMemo: (fn) => fn(),
        useRef: () => ({ current: null }),
        useState: (init) => [typeof init === 'function' ? init() : init, noop],
        useSyncExternalStore: (_sub, snap) => snap(),
      }
    }
    if (id === 'react/jsx-runtime') {
      return { jsx: noop, jsxs: noop, Fragment: Symbol.for('react.fragment') }
    }
    return {}
  })

  assert.deepEqual(Array.from(exported.inject), ['slots', 'sidebarRightTabs', 'sidebarRight'])
  assert.equal(typeof exported.apply, 'function')

  const registeredSlots = []
  const registeredTabs = []
  const disposers = []
  exported.apply({
    effect(fn) {
      disposers.push(fn())
    },
    sidebarRightTabs: {
      register(def) {
        registeredTabs.push(def)
        return noop
      },
    },
    sidebarRight: {
      openTab: noop,
    },
    slots: {
      inject(_slot, factory) {
        factory()
        return noop
      },
      register(opts) {
        registeredSlots.push(opts)
        return noop
      },
    },
  })

  assert.equal(registeredTabs.length, 1)
  assert.equal(registeredTabs[0].id, '@morphize/dsh')
  assert.equal(registeredTabs[0].kind, 'morphize-memory')
  assert.deepEqual(
    registeredSlots.map((s) => `${s.name}:${s.id ?? s.key}`),
    [
      'conversation.input.right:morphize-memory-cap',
      'conversation.session.header.utilities:morphize-memory-inspector',
      'sidebar.right.pane.tab:@morphize/dsh',
      'sidebar.right.pane.tab.title:@morphize/dsh',
      'conversation.composer.dock:usage',
    ],
  )
  const usageSlot = registeredSlots.find((s) => s.name === 'conversation.composer.dock')
  assert.equal(usageSlot?.priority, -10)
})

test('@morphize/dsh resolves 256K model contextWindow on cold state read without prior turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-cold256k-'))
  let harness
  let server
  try {
    harness = await bootTestHarnessWithUiHost(
      dir,
      () => ({ text: 'ok' }),
      {},
      { contextWindow: 256_000, defaultMaxTokens: 8_192 },
    )

    const { ctx, registeredRoutes } = harness
    const morphizeRoute = registeredRoutes[0]
    assert.ok(morphizeRoute)

    await ctx.agents.create({
      sessionId: 'sess-cold-256k',
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })

    server = createServer(async (req, res) => {
      await morphizeRoute.handler(req, res)
    })
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const limitResp = await fetch(`${baseUrl}/api/morphize/limit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-cold-256k', hardTokenLimit: 256_000 }),
    })
    assert.equal(limitResp.status, 200)
    const limitJson = await limitResp.json()
    assert.equal(limitJson.budget.contextWindow, 256_000)
    assert.equal(limitJson.budget.physicalPromptLimit, 247_808)
    assert.equal(limitJson.budget.effectiveHardLimit, 247_808)
    assert.equal(limitJson.pressure.level, 'normal')

    const stateResp = await fetch(`${baseUrl}/api/morphize/state?sessionId=sess-cold-256k`)
    assert.equal(stateResp.status, 200)
    const stateJson = await stateResp.json()
    assert.equal(stateJson.budget.contextWindow, 256_000)
    assert.equal(stateJson.budget.effectiveHardLimit, 247_808)

    const ctxResp = await fetch(`${baseUrl}/api/morphize/context?sessionId=sess-cold-256k`)
    assert.equal(ctxResp.status, 200)
    const ctxJson = await ctxResp.json()
    assert.equal(ctxJson.pressure.hardLimit, 247_808)
  } finally {
    if (server) {
      await new Promise((resolveClose) => server.close(resolveClose))
    }
    if (harness) {
      await harness.ctx.fiber.dispose().catch(() => {})
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('@morphize/dsh enforces DSH host HTTP admission via peer, connection.requestRejection, connection.admit, and fails closed', async () => {
  // 1. connection.requestRejection rejects 401/403 across GET, SSE, and POST without mutating state.
  {
    const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-auth-rej-'))
    let harness
    let server
    let rejectionStatus = 403
    try {
      harness = await bootTestHarnessWithUiHost(
        dir,
        () => ({ text: 'ok' }),
        {},
        {},
        {
          connection: {
            requestRejection: () => rejectionStatus,
          },
        },
      )
      const { ctx, registeredRoutes } = harness
      const morphizeRoute = registeredRoutes[0]
      await ctx.agents.create({
        sessionId: 'sess-auth-rej',
        agentOptions: { provider: 'mock', model: 'mock-model' },
      })

      let currentPeer = undefined
      server = createServer(async (req, res) => {
        await morphizeRoute.handler(req, res, currentPeer)
      })
      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const baseUrl = `http://127.0.0.1:${server.address().port}`

      const stateRes = await fetch(`${baseUrl}/api/morphize/state?sessionId=sess-auth-rej`)
      assert.equal(stateRes.status, 403)
      assert.equal(await stateRes.text(), '')

      const sseRes = await fetch(`${baseUrl}/api/morphize/events?sessionId=sess-auth-rej`)
      assert.equal(sseRes.status, 403)
      assert.equal(await sseRes.text(), '')

      rejectionStatus = 401
      const postRes = await fetch(`${baseUrl}/api/morphize/limit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-auth-rej', hardTokenLimit: 32_000 }),
      })
      assert.equal(postRes.status, 401)
      assert.equal(await postRes.text(), '')

      // Passing an admitted Peer (DSH >= 0.2.3) bypasses re-admission and reads unchanged state.
      currentPeer = { signal: { aborted: false } }
      const allowedRes = await fetch(`${baseUrl}/api/morphize/state?sessionId=sess-auth-rej`)
      assert.equal(allowedRes.status, 200)
      const allowedState = await allowedRes.json()
      assert.equal(allowedState.budget.sessionHardTokenLimit, null)

      // Aborted Peer is rejected with 401.
      currentPeer = { signal: { aborted: true } }
      const abortedRes = await fetch(`${baseUrl}/api/morphize/state?sessionId=sess-auth-rej`)
      assert.equal(abortedRes.status, 401)
      assert.equal(await abortedRes.text(), '')
    } finally {
      if (server) {
        await new Promise((resolveClose) => server.close(resolveClose))
      }
      if (harness) {
        await harness.ctx.fiber.dispose().catch(() => {})
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 2. connection.admit fallback accepts valid peers and rejects denials.
  {
    const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-auth-admit-'))
    let harness
    let server
    let admitResult = { rejection: 403 }
    try {
      harness = await bootTestHarnessWithUiHost(
        dir,
        () => ({ text: 'ok' }),
        {},
        {},
        {
          connection: {
            admit: () => admitResult,
          },
        },
      )
      const { ctx, registeredRoutes } = harness
      const morphizeRoute = registeredRoutes[0]
      await ctx.agents.create({
        sessionId: 'sess-auth-admit',
        agentOptions: { provider: 'mock', model: 'mock-model' },
      })

      server = createServer(async (req, res) => {
        await morphizeRoute.handler(req, res)
      })
      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const baseUrl = `http://127.0.0.1:${server.address().port}`

      const deniedRes = await fetch(`${baseUrl}/api/morphize/state?sessionId=sess-auth-admit`)
      assert.equal(deniedRes.status, 403)
      assert.equal(await deniedRes.text(), '')

      admitResult = { peer: { signal: { aborted: false } } }
      const okRes = await fetch(`${baseUrl}/api/morphize/state?sessionId=sess-auth-admit`)
      assert.equal(okRes.status, 200)
    } finally {
      if (server) {
        await new Promise((resolveClose) => server.close(resolveClose))
      }
      if (harness) {
        await harness.ctx.fiber.dispose().catch(() => {})
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 3. Fail-closed (503) when neither peer nor connection service is available.
  {
    const dir = mkdtempSync(join(tmpdir(), 'morphize-dsh-auth-closed-'))
    let harness
    let server
    try {
      harness = await bootTestHarnessWithUiHost(
        dir,
        () => ({ text: 'ok' }),
        {},
        {},
        { connection: null },
      )
      const { registeredRoutes } = harness
      const morphizeRoute = registeredRoutes[0]
      server = createServer(async (req, res) => {
        await morphizeRoute.handler(req, res)
      })
      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const baseUrl = `http://127.0.0.1:${server.address().port}`

      const res = await fetch(`${baseUrl}/api/morphize/state?sessionId=sess-missing-conn`)
      assert.equal(res.status, 503)
      assert.equal(await res.text(), '')
    } finally {
      if (server) {
        await new Promise((resolveClose) => server.close(resolveClose))
      }
      if (harness) {
        await harness.ctx.fiber.dispose().catch(() => {})
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }
})


