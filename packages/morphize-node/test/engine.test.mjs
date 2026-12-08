import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MorphizeEngine, staticProtocol } from '../index.mjs'

test('MorphizeEngine napi-rs full round-trip with English and CJK FTS5 recall', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morphize-node-'))
  try {
    const dbPath = join(dir, 'test.db')
    const engine = await MorphizeEngine.open(dbPath)
    const head = await engine.ensureContext('ctx-node-1')
    assert.equal(head.mindVersion, 0)

    const ingest = await engine.ingestObservations('ctx-node-1', [
      {
        externalId: 'u-1',
        hostSeq: 1,
        turn: 1,
        kind: 'user_message',
        body: 'Project Apollo uses 权限 guards and instant 回滚.',
      },
    ])
    assert.equal(ingest.insertedCount, 1)
    assert.equal(ingest.items[0].refAlias, '@e1')

    const proj1 = await engine.project('ctx-node-1', {
      turn: 1,
      tokenBudget: 24000,
      softTokenLimit: 16800,
      maintenanceReserveTokens: 4000,
      currentTurnPointerIds: ['obs-1'],
    })
    assert.match(proj1.renderedSexpr, /current-turn-below/)
    assert.doesNotMatch(proj1.renderedSexpr, /instant/)
    assert.equal(proj1.pressure.level, 'normal')
    assert.equal(proj1.pressure.hardLimit, 24000)
    assert.equal(proj1.pressure.criticalLimit, 20000)
    assert.equal(proj1.pressure.estimatedTokens, proj1.estimatedTokens)

    const eval1 = await engine.evaluatePressure('ctx-node-1', {
      turn: 1,
      tokenBudget: 24000,
      softTokenLimit: 16800,
      maintenanceReserveTokens: 4000,
      currentTurnPointerIds: ['obs-1'],
    })
    assert.equal(eval1.level, 'normal')
    assert.equal(eval1.estimatedTokens, proj1.pressure.estimatedTokens)

    const tx = await engine.applyContextTx(
      'ctx-node-1',
      '(context-tx (base-version 0) (reason "absorb u-1") (derive f1 (from @e1) (fact "Apollo RBAC + rollback")) (retire @e1))',
    )
    assert.equal(tx.newVersion, 1)

    const proj2 = await engine.project('ctx-node-1', { turn: 2 })
    assert.equal(proj2.mindVersion, 1)
    assert.match(proj2.renderedSexpr, /Apollo RBAC/)

    const cjkRecall = await engine.recall('ctx-node-1', {
      mode: 'search',
      query: '权限',
    })
    assert.equal(cjkRecall.hits.length, 1)
    assert.equal(cjkRecall.hits[0].itemId, 'obs-1')
    assert.equal(cjkRecall.hits[0].retired, true)

    assert.match(staticProtocol(), /morphize-protocol/)
    await engine.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
