import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import morphizePlugin, {
  isMorphizeSnapshotMessage,
  parseJsonlTranscriptMessages,
  resolveMorphizeConfig,
} from '../dist/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')

function createMockOpenClawApi(pluginConfig = {}, extra = {}) {
  const engines = new Map()
  const toolFactories = new Map()
  const commands = new Map()
  const hooks = new Map()
  const logs = []

  const api = {
    id: 'morphize',
    name: 'Morphize Structured Context Engine',
    pluginConfig,
    ...(extra.registrationMode ? { registrationMode: extra.registrationMode } : {}),
    ...(extra.runtime ? { runtime: extra.runtime } : {}),
    logger: {
      info: (msg) => logs.push(msg),
      warn: (msg) => logs.push(msg),
      error: (msg) => logs.push(msg),
    },
    registerContextEngine(id, factory) {
      engines.set(id, factory)
    },
    registerTool(toolOrFactory, options = {}) {
      const key =
        options.name ??
        (typeof toolOrFactory === 'function' ? 'unknown' : toolOrFactory.name)
      toolFactories.set(key, toolOrFactory)
    },
    registerCommand(command) {
      commands.set(command.name, command)
    },
    on(hookName, handler, options) {
      const list = hooks.get(hookName) ?? []
      list.push({ handler, priority: options?.priority ?? 0 })
      hooks.set(hookName, list)
    },
  }

  return { api, engines, toolFactories, commands, hooks, logs }
}

function getTool(toolFactories, name, ctx) {
  const entry = toolFactories.get(name)
  assert.ok(entry, `Expected tool "${name}" to be registered`)
  return typeof entry === 'function' ? entry(ctx) : entry
}

async function runBeforeToolCall(hooks, toolName, ctx) {
  const list = hooks.get('before_tool_call') ?? []
  for (const item of list) {
    const res = await item.handler({ toolName, params: {} }, ctx)
    if (res?.block) return res
  }
  return undefined
}

test('openclaw.plugin.json & package.json contracts and cli-metadata mode', async () => {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
  const manifest = JSON.parse(readFileSync(join(pkgRoot, 'openclaw.plugin.json'), 'utf8'))

  assert.equal(pkg.name, '@morphize/openclaw')
  assert.deepEqual(pkg.openclaw.extensions, ['./dist/index.js'])
  assert.equal(manifest.id, 'morphize')
  assert.equal(manifest.kind, 'context-engine')
  assert.deepEqual(manifest.contracts.tools, ['context_tx', 'recall'])
  assert.equal(typeof morphizePlugin.configSchema?.parse, 'function')

  const tmp = mkdtempSync(join(tmpdir(), 'morphize-openclaw-meta-'))
  try {
    const dbPath = join(tmp, 'should-not-exist.db')
    const mock = createMockOpenClawApi(
      { dbPath },
      { registrationMode: 'cli-metadata' },
    )
    morphizePlugin.register(mock.api)
    assert.equal(mock.engines.size, 0)
    assert.equal(mock.toolFactories.size, 0)
    assert.equal(existsSync(dbPath), false)

    const parsedCfg = morphizePlugin.configSchema.parse({ dbPath, inboxLimit: 25 })
    assert.equal(parsedCfg.dbPath, dbPath)
    assert.equal(parsedCfg.inboxLimit, 25)
    assert.equal(
      resolveMorphizeConfig({}, { OPENCLAW_STATE_DIR: tmp }).dbPath,
      join(tmp, 'morphize.db'),
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('full ContextEngine lifecycle: bootstrap JSONL, ingest deduplication, assemble snapshot, context_tx & CJK recall', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'morphize-openclaw-life-'))
  const dbPath = join(tmp, 'morphize.db')
  const sessionFile = join(tmp, 'session.jsonl')

  writeFileSync(
    sessionFile,
    [
      JSON.stringify({
        type: 'message',
        id: 'hist-1',
        message: { role: 'user', content: 'Project Apollo requires 权限校验 and instant rollback.' },
      }),
      JSON.stringify({
        type: 'message',
        id: 'hist-2',
        message: { role: 'assistant', content: 'Understood, enforcing RBAC guards and rollback checks.' },
      }),
      'not-valid-json',
    ].join('\n'),
    'utf8',
  )

  const parsedLines = parseJsonlTranscriptMessages(readFileSync(sessionFile, 'utf8'))
  assert.equal(parsedLines.length, 2)

  const mock = createMockOpenClawApi({ dbPath })
  morphizePlugin.register(mock.api)

  const factory = mock.engines.get('morphize')
  assert.ok(factory)
  const engine = await factory()
  assert.equal(engine.info.id, 'morphize')
  assert.equal(engine.info.ownsCompaction, true)

  const sessionId = 'oc-session-1'
  try {
    // 1. Bootstrap imports JSONL transcript idempotently
    const boot = await engine.bootstrap({ sessionId, sessionFile })
    assert.equal(boot.bootstrapped, true)
    assert.equal(boot.importedMessages, 2)

    // 2. Heartbeat turns are skipped; duplicate messages are deduplicated cleanly
    const hb = await engine.ingest({
      sessionId,
      isHeartbeat: true,
      message: { id: 'hb-1', role: 'user', content: 'HEARTBEAT_OK' },
    })
    assert.equal(hb.ingested, false)

    const dupBatch = await engine.ingestBatch({
      sessionId,
      messages: parsedLines,
    })
    assert.equal(dupBatch.ingestedCount, 0)

    // 3. Assemble projects Mind + Inbox snapshot plus current turn tail, excluding snapshots from re-ingest
    const currentUser = { id: 'u-2', role: 'user', content: 'Now check deployment status.' }
    const fakePreviousSnapshot = {
      role: 'user',
      content: '<!-- morphize-context-snapshot -->\n(morphize-context (old-snapshot))',
    }
    assert.equal(isMorphizeSnapshotMessage(fakePreviousSnapshot), true)

    const assembled1 = await engine.assemble({
      sessionId,
      tokenBudget: 32000,
      messages: [fakePreviousSnapshot, ...parsedLines, currentUser],
    })
    assert.match(assembled1.systemPromptAddition ?? '', /morphize-protocol/)
    assert.match(assembled1.systemPromptAddition ?? '', /openclaw-host-binding/)
    assert.equal(assembled1.messages.length, 2)
    assert.equal(isMorphizeSnapshotMessage(assembled1.messages[0]), true)
    assert.equal(assembled1.messages[1].id, 'u-2')
    assert.match(assembled1.messages[0].content[0].text, /current-turn-below/)
    assert.doesNotMatch(assembled1.messages[0].content[0].text, /old-snapshot/)

    // 4. afterTurn ingests assistant response cleanly
    await engine.afterTurn({
      sessionId,
      prePromptMessageCount: 3,
      messages: [
        ...parsedLines,
        currentUser,
        { id: 'a-2', role: 'assistant', content: 'Deployment status verified green.' },
      ],
    })

    // 5. context_tx derives protected Mind frame & retires historical observations
    const txTool = getTool(mock.toolFactories, 'context_tx', { sessionId })
    const txResult = await txTool.execute('call-tx-1', {
      tx: '(context-tx (base-version 0) (reason "distill apollo policy") (derive f1 (from @e1 @e2) (fact "Apollo enforces RBAC guards and instant rollback")) (protect f1) (retire @e1 @e2))',
    })
    assert.equal(txResult.details.receipt.newVersion, 1)

    // Next assemble shrinks Inbox & retains protected Mind frame
    const assembled2 = await engine.assemble({
      sessionId,
      tokenBudget: 32000,
      messages: [...parsedLines, currentUser],
    })
    assert.match(assembled2.messages[0].content[0].text, /Apollo enforces RBAC/)
    assert.doesNotMatch(assembled2.messages[0].content[0].text, /Understood, enforcing RBAC/)

    // 6. recall retrieves retired CJK & English history via SQLite FTS5
    const recallTool = getTool(mock.toolFactories, 'recall', { sessionId })
    const recallRes = await recallTool.execute('call-rec-1', {
      mode: 'search',
      query: '权限',
    })
    assert.equal(recallRes.details.hits.length, 1)
    assert.equal(recallRes.details.hits[0].retired, true)
    assert.match(recallRes.content[0].text, /权限/)
  } finally {
    await engine.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('critical-pressure before_tool_call gate, fuse cap, and compact() behavior', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'morphize-openclaw-gate-'))
  const dbPath = join(tmp, 'morphize.db')
  const mock = createMockOpenClawApi({
    dbPath,
    tokenBudget: 2400,
    softTokenLimit: 1400,
    maintenanceReserveTokens: 500,
    maxMaintenanceTxPerTurn: 2,
  })
  morphizePlugin.register(mock.api)

  const engine = await mock.engines.get('morphize')()
  const sessionId = 'oc-session-gate'

  try {
    const heavyMessages = []
    for (let i = 1; i <= 22; i += 1) {
      heavyMessages.push({
        id: `m-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `Audit trace entry ${i}: ` + 'Detailed diagnostic verification record. '.repeat(8),
      })
    }
    heavyMessages.push({
      id: 'm-current',
      role: 'user',
      content: 'Continue investigation now.',
    })

    const assembled = await engine.assemble({
      sessionId,
      messages: heavyMessages,
    })
    assert.match(assembled.systemPromptAddition ?? '', /openclaw-critical-gate/)

    // Non-maintenance tool blocked while critical gate is active
    const blocked = await runBeforeToolCall(mock.hooks, 'exec', { sessionId })
    assert.equal(blocked?.block, true)
    assert.match(blocked?.blockReason ?? '', /TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE/)

    // context_tx and recall are explicitly allowed during gate
    assert.equal(await runBeforeToolCall(mock.hooks, 'context_tx', { sessionId }), undefined)
    assert.equal(await runBeforeToolCall(mock.hooks, 'recall', { sessionId }), undefined)

    // Execute context_tx to distill & retire heavy observations -> gate auto-releases
    const retireRefs = Array.from({ length: 22 }, (_, idx) => `@e${idx + 1}`).join(' ')
    const txTool = getTool(mock.toolFactories, 'context_tx', { sessionId })
    await txTool.execute('call-tx-rel', {
      tx: `(context-tx (base-version 0) (reason "free space") (derive f1 (from @e1 @e2) (fact "Traces 1-22 audited")) (retire ${retireRefs}))`,
    })
    assert.equal(await runBeforeToolCall(mock.hooks, 'exec', { sessionId }), undefined)

    // Verify compact({ force: true }) re-arms critical maintenance when requested
    const compactRes = await engine.compact({
      sessionId,
      force: true,
    })
    assert.equal(compactRes.ok, true)
    assert.equal(compactRes.compacted, true)
    const blockedAfterCompact = await runBeforeToolCall(mock.hooks, 'read_file', { sessionId })
    assert.equal(blockedAfterCompact?.block, true)

    // Re-exceed critical limit and test fuse cap (maxMaintenanceTxPerTurn = 2) while pressure stays critical
    const overflowBatch = []
    for (let i = 1; i <= 30; i += 1) {
      overflowBatch.push({
        id: `ov-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `Overflow diagnostic trace ${i}: ` + 'Detailed verification payload. '.repeat(8),
      })
    }
    await engine.assemble({
      sessionId,
      messages: [...overflowBatch, { id: 'ov-cur', role: 'user', content: 'Check fuse now.' }],
    })
    assert.equal((await runBeforeToolCall(mock.hooks, 'read_file', { sessionId }))?.block, true)

    // 1st maintenance tx only retires @e24 -> still well above criticalLimit, gate stays active
    await txTool.execute('call-tx-fuse-1', {
      tx: '(context-tx (base-version 1) (reason "fuse step 1") (derive f2 (from @e24) (fact "Step 1")) (retire @e24))',
    })
    assert.equal((await runBeforeToolCall(mock.hooks, 'read_file', { sessionId }))?.block, true)

    // 2nd maintenance tx reaches maxMaintenanceTxPerTurn (2) -> fuse releases tool gate
    await txTool.execute('call-tx-fuse-2', {
      tx: '(context-tx (base-version 2) (reason "fuse step 2") (derive f3 (from @e25) (fact "Step 2")) (retire @e25))',
    })
    assert.equal(await runBeforeToolCall(mock.hooks, 'read_file', { sessionId }), undefined)
  } finally {
    await engine.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('/morphize slash command supports status, limits, auto, inspect, recall, and validation', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'morphize-openclaw-cmd-'))
  const dbPath = join(tmp, 'morphize.db')
  const mock = createMockOpenClawApi({ dbPath })
  morphizePlugin.register(mock.api)

  const engine = await mock.engines.get('morphize')()
  const cmd = mock.commands.get('morphize')
  assert.ok(cmd)

  const sessionId = 'oc-session-cmd'
  try {
    await engine.ingestBatch({
      sessionId,
      messages: [
        { id: 'c-1', role: 'user', content: 'Remember Apollo uses Vault KMS.' },
        { id: 'c-2', role: 'assistant', content: 'Noted Vault KMS requirement.' },
      ],
    })

    const txTool = getTool(mock.toolFactories, 'context_tx', { sessionId })
    await txTool.execute('cmd-tx', {
      tx: '(context-tx (base-version 0) (reason "store kms") (derive f1 (from @e1) (fact "Apollo uses Vault KMS")) (protect f1) (retire @e1))',
    })

    const set64k = await cmd.handler({ sessionId, args: '64k' })
    assert.match(set64k.text, /64,000/)

    const status = await cmd.handler({ sessionId, args: 'status' })
    assert.match(status.text, /Mind: v1 \| 1 active \(1 protected\)/)
    assert.match(status.text, /64,000 \(override\)/)

    const inspect = await cmd.handler({ sessionId, args: 'inspect' })
    assert.match(inspect.text, /f1 \[protected\]/)
    assert.match(inspect.text, /Apollo uses Vault KMS/)

    const recall = await cmd.handler({ sessionId, args: 'recall Vault' })
    assert.match(recall.text, /obs-1/)

    const resetAuto = await cmd.handler({ sessionId, args: 'auto' })
    assert.match(resetAuto.text, /reset to auto/)

    const invalid = await cmd.handler({ sessionId, args: '100' })
    assert.match(invalid.text, /Invalid limit/)

    const help = await cmd.handler({ sessionId, args: 'help' })
    assert.match(help.text, /\/morphize 64k/)
  } finally {
    await engine.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})
