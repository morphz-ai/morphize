import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  PREBUILT_TARGETS,
  detectLibc,
  loadNativeBinding,
  resolvePlatformTriplet,
} from '../loader.mjs'

test('detectLibc distinguishes glibc vs musl on linux and returns null elsewhere', () => {
  assert.equal(detectLibc({ platform: 'darwin' }), null)
  assert.equal(detectLibc({ platform: 'win32' }), null)

  assert.equal(
    detectLibc({
      platform: 'linux',
      report: { getReport: () => ({ header: { glibcVersionRuntime: '2.35' } }) },
    }),
    'glibc',
  )

  assert.equal(
    detectLibc({
      platform: 'linux',
      report: { getReport: () => ({ header: {} }) },
    }),
    'musl',
  )
})

test('resolvePlatformTriplet maps all supported platforms and rejects unsupported ones', () => {
  assert.deepEqual(PREBUILT_TARGETS, [
    'darwin-arm64',
    'darwin-x64',
    'linux-x64-gnu',
    'linux-arm64-gnu',
    'win32-x64-msvc',
  ])

  assert.equal(resolvePlatformTriplet({ platform: 'darwin', arch: 'arm64' }), 'darwin-arm64')
  assert.equal(resolvePlatformTriplet({ platform: 'darwin', arch: 'x64' }), 'darwin-x64')
  assert.equal(
    resolvePlatformTriplet({ platform: 'linux', arch: 'x64', libc: 'glibc' }),
    'linux-x64-gnu',
  )
  assert.equal(
    resolvePlatformTriplet({ platform: 'linux', arch: 'arm64', libc: 'glibc' }),
    'linux-arm64-gnu',
  )
  assert.equal(
    resolvePlatformTriplet({ platform: 'linux', arch: 'x64', libc: 'musl' }),
    'linux-x64-musl',
  )
  assert.equal(resolvePlatformTriplet({ platform: 'win32', arch: 'x64' }), 'win32-x64-msvc')
  assert.equal(resolvePlatformTriplet({ platform: 'freebsd', arch: 'x64' }), null)
  assert.equal(resolvePlatformTriplet({ platform: 'win32', arch: 'ia32' }), null)
})

test('loadNativeBinding honors MORPHIZE_NATIVE_PATH first and errors clearly if missing', () => {
  const custom = '/tmp/custom/morphize.node'
  const calls = []
  const binding = loadNativeBinding({
    here: '/app/node_modules/@morphize/core',
    packageName: '@morphize/core',
    env: { MORPHIZE_NATIVE_PATH: custom },
    exists: (p) => p === custom,
    requireFn: (id) => {
      calls.push(id)
      return { ok: true }
    },
  })
  assert.deepEqual(binding, { ok: true })
  assert.deepEqual(calls, [custom])

  assert.throws(
    () =>
      loadNativeBinding({
        here: '/app/node_modules/@morphize/core',
        packageName: '@morphize/core',
        env: { MORPHIZE_NATIVE_PATH: '/nonexistent/addon.node' },
        exists: () => false,
        requireFn: () => ({}),
      }),
    /MORPHIZE_NATIVE_PATH points to "\/nonexistent\/addon\.node", which does not exist/,
  )
})

test('loadNativeBinding prefers local triplet, then legacy local, then optionalDependency package', () => {
  const here = '/pkg/morphize-node'
  const localTriplet = join(here, 'morphize_node.linux-x64-gnu.node')
  const legacyLocal = join(here, 'morphize_node.linux-x64.node')

  // 1. Local triplet takes precedence over legacy local
  const calls1 = []
  loadNativeBinding({
    here,
    packageName: '@morphize/core',
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
    env: {},
    exists: (p) => p === localTriplet || p === legacyLocal,
    requireFn: (id) => {
      calls1.push(id)
      return { source: id }
    },
  })
  assert.deepEqual(calls1, [localTriplet])

  // 2. Legacy local fallback works
  const calls2 = []
  loadNativeBinding({
    here,
    packageName: '@morphize/core',
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
    env: {},
    exists: (p) => p === legacyLocal,
    requireFn: (id) => {
      calls2.push(id)
      return { source: id }
    },
  })
  assert.deepEqual(calls2, [legacyLocal])

  // 3. No local files -> optionalDependency package using package.json name
  const calls3 = []
  const loaded = loadNativeBinding({
    here,
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
    env: {},
    exists: () => false,
    readFile: () => JSON.stringify({ name: '@custom/core' }),
    requireFn: (id) => {
      calls3.push(id)
      return { source: id }
    },
  })
  assert.deepEqual(loaded, { source: '@custom/core-linux-x64-gnu' })
  assert.deepEqual(calls3, ['@custom/core-linux-x64-gnu'])
})

test('loadNativeBinding surfaces underlying dlopen failure and supported targets when missing', () => {
  assert.throws(
    () =>
      loadNativeBinding({
        here: '/pkg/morphize-node',
        packageName: '@morphize/core',
        platform: 'linux',
        arch: 'x64',
        libc: 'glibc',
        env: {},
        exists: () => false,
        requireFn: () => {
          const err = new Error('GLIBC_2.39 not found')
          err.code = 'ERR_DLOPEN_FAILED'
          throw err
        },
      }),
    /GLIBC_2\.39 not found.*Supported prebuilt targets: darwin-arm64, darwin-x64, linux-x64-gnu, linux-arm64-gnu, win32-x64-msvc/,
  )

  assert.throws(
    () =>
      loadNativeBinding({
        here: '/pkg/morphize-node',
        packageName: '@morphize/core',
        platform: 'linux',
        arch: 'x64',
        libc: 'musl',
        env: {},
        exists: () => false,
        requireFn: () => {
          const err = new Error("Cannot find module '@morphize/core-linux-x64-musl'")
          err.code = 'MODULE_NOT_FOUND'
          throw err
        },
      }),
    /detected target: linux-x64-musl.*Supported prebuilt targets: darwin-arm64, darwin-x64, linux-x64-gnu, linux-arm64-gnu, win32-x64-msvc.*MORPHIZE_NATIVE_PATH/,
  )
})
