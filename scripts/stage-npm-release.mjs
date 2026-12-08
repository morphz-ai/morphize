import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePlatformTriplet } from '../packages/morphize-node/loader.mjs'

const PLATFORM_META = {
  'darwin-arm64': { os: 'darwin', cpu: 'arm64' },
  'darwin-x64': { os: 'darwin', cpu: 'x64' },
  'linux-x64-gnu': { os: 'linux', cpu: 'x64', libc: 'glibc' },
  'linux-arm64-gnu': { os: 'linux', cpu: 'arm64', libc: 'glibc' },
  'win32-x64-msvc': { os: 'win32', cpu: 'x64' },
}

const ALL_TRIPLETS = Object.keys(PLATFORM_META)
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

function parseArgs(argv) {
  const opts = {
    artifactsDir: null,
    local: false,
    allowPartial: false,
    outDir: null,
    version: null,
    scope: null,
    pack: false,
    verifyLocal: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--artifacts-dir') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --artifacts-dir')
      opts.artifactsDir = value
    } else if (arg === '--local') {
      opts.local = true
    } else if (arg === '--allow-partial') {
      opts.allowPartial = true
    } else if (arg === '--out-dir') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --out-dir')
      opts.outDir = value
    } else if (arg === '--version') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --version')
      opts.version = value.replace(/^v/, '')
    } else if (arg === '--scope') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --scope')
      if (!value.startsWith('@') || value.includes('/')) {
        throw new Error(`Invalid --scope "${value}". Expected format like "@morphize".`)
      }
      opts.scope = value
    } else if (arg === '--pack') {
      opts.pack = true
    } else if (arg === '--verify-local') {
      opts.verifyLocal = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return opts
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function writeJson(path, data) {
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

function rewriteScopedName(originalName, newScope) {
  if (!newScope) return originalName
  const slashIdx = originalName.indexOf('/')
  const bare = slashIdx >= 0 ? originalName.slice(slashIdx + 1) : originalName
  return `${newScope}/${bare}`
}

function walkFiles(dir, result = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      walkFiles(full, result)
    } else {
      result.push(full)
    }
  }
  return result
}

function collectArtifacts(opts, repoRoot) {
  const corePkgDir = join(repoRoot, 'packages', 'morphize-node')
  const found = new Map()

  if (opts.artifactsDir) {
    const root = resolve(opts.artifactsDir)
    if (!existsSync(root)) {
      throw new Error(`Artifacts directory does not exist: ${root}`)
    }
    for (const file of walkFiles(root)) {
      const match = file.match(/morphize_node\.([a-z0-9-]+)\.node$/)
      if (match && PLATFORM_META[match[1]]) {
        const triplet = match[1]
        if (found.has(triplet)) {
          throw new Error(`Duplicate artifact for "${triplet}": ${found.get(triplet)} and ${file}`)
        }
        found.set(triplet, file)
      }
    }
  }

  if (opts.local) {
    const localTriplet = resolvePlatformTriplet()
    if (!localTriplet || !PLATFORM_META[localTriplet]) {
      throw new Error(
        `Current host ${process.platform}/${process.arch} does not map to a supported prebuilt target.`,
      )
    }
    if (!found.has(localTriplet)) {
      const candidates = [
        join(corePkgDir, `morphize_node.${localTriplet}.node`),
        join(corePkgDir, `morphize_node.${process.platform}-${process.arch}.node`),
      ]
      const hit = candidates.find((p) => existsSync(p))
      if (!hit) {
        throw new Error(
          `No local native addon found for ${localTriplet}. Checked: ${candidates.join(', ')}. Run "pnpm --filter @morphize/core build" first.`,
        )
      }
      found.set(localTriplet, hit)
    }
  }

  if (!opts.local && !opts.allowPartial) {
    const missing = ALL_TRIPLETS.filter((t) => !found.has(t))
    if (missing.length > 0) {
      throw new Error(
        `Missing native build artifacts for target(s): ${missing.join(', ')}. Pass --allow-partial or --local for partial staging.`,
      )
    }
  }

  if (found.size === 0) {
    throw new Error('No native build artifacts found. Pass --artifacts-dir <dir> or --local.')
  }

  return found
}

function assertNoNodeFiles(dir) {
  const bad = walkFiles(dir).filter((file) => file.endsWith('.node'))
  if (bad.length > 0) {
    throw new Error(`Unexpected .node files in ${dir}: ${bad.join(', ')}`)
  }
}

function packPackage(pkgDir, tarballsDir) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const out = execFileSync(
    npmCmd,
    ['pack', '--json', '--pack-destination', tarballsDir],
    { cwd: pkgDir, encoding: 'utf8' },
  )
  const parsed = JSON.parse(out)
  const filename = parsed?.[0]?.filename
  if (!filename) {
    throw new Error(`npm pack in ${pkgDir} did not return filename: ${out}`)
  }
  return join(tarballsDir, filename)
}

function listTarEntries(tgzPath) {
  const out = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' })
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function readTarEntryText(tgzPath, entryPath) {
  return execFileSync('tar', ['-xOf', tgzPath, entryPath], { encoding: 'utf8' })
}

function verifyTarballs(staged, version) {
  for (const plat of staged.platforms) {
    const entries = listTarEntries(plat.tarball)
    const expectedNode = `package/morphize_node.${plat.triplet}.node`
    assert.ok(entries.includes(expectedNode), `${plat.tarball} missing ${expectedNode}`)
    assert.ok(entries.includes('package/package.json'), `${plat.tarball} missing package/package.json`)
    assert.ok(entries.includes('package/LICENSE'), `${plat.tarball} missing package/LICENSE`)
    const manifest = JSON.parse(readTarEntryText(plat.tarball, 'package/package.json'))
    assert.equal(manifest.version, version)
    assert.equal(manifest.main, `morphize_node.${plat.triplet}.node`)
  }

  if (staged.core.tarball) {
    const entries = listTarEntries(staged.core.tarball)
    const nodeFiles = entries.filter((e) => e.endsWith('.node'))
    assert.equal(
      nodeFiles.length,
      0,
      `${staged.core.tarball} must not bundle .node binaries, found: ${nodeFiles.join(', ')}`,
    )
    for (const required of [
      'package/index.mjs',
      'package/loader.mjs',
      'package/index.d.ts',
      'package/package.json',
      'package/LICENSE',
    ]) {
      assert.ok(entries.includes(required), `${staged.core.tarball} missing ${required}`)
    }
    const manifest = JSON.parse(readTarEntryText(staged.core.tarball, 'package/package.json'))
    assert.equal(manifest.version, version)
    for (const triplet of ALL_TRIPLETS) {
      assert.equal(
        manifest.optionalDependencies?.[`${staged.core.name}-${triplet}`],
        version,
        `Missing optionalDependency ${staged.core.name}-${triplet}@${version} in core tarball`,
      )
    }
  }

  if (staged.dsh.tarball) {
    const entries = listTarEntries(staged.dsh.tarball)
    for (const required of [
      'package/lib/index.js',
      'package/lib/client.js',
      'package/cordis.patch.yml',
      'package/package.json',
      'package/LICENSE',
    ]) {
      assert.ok(entries.includes(required), `${staged.dsh.tarball} missing ${required}`)
    }
    const rawPkg = readTarEntryText(staged.dsh.tarball, 'package/package.json')
    assert.ok(!rawPkg.includes('workspace:'), `${staged.dsh.tarball} still contains "workspace:"`)
    const manifest = JSON.parse(rawPkg)
    assert.equal(manifest.version, version)
    assert.ok(manifest.dependencies?.[staged.core.name], `Missing dependency on ${staged.core.name}`)
  }

  if (staged.openclaw.tarball) {
    const entries = listTarEntries(staged.openclaw.tarball)
    for (const required of [
      'package/dist/index.js',
      'package/openclaw.plugin.json',
      'package/package.json',
      'package/LICENSE',
    ]) {
      assert.ok(entries.includes(required), `${staged.openclaw.tarball} missing ${required}`)
    }
    const rawPkg = readTarEntryText(staged.openclaw.tarball, 'package/package.json')
    assert.ok(!rawPkg.includes('workspace:'), `${staged.openclaw.tarball} still contains "workspace:"`)
    const manifest = JSON.parse(rawPkg)
    assert.equal(manifest.version, version)
    assert.ok(manifest.dependencies?.[staged.core.name], `Missing dependency on ${staged.core.name}`)
  }
}

function runIsolatedSmokeTest(staged, tarballsDir) {
  const localTriplet = resolvePlatformTriplet()
  if (!localTriplet) {
    throw new Error(`Cannot run --verify-local on unsupported host ${process.platform}/${process.arch}`)
  }
  const localPlat = staged.platforms.find((p) => p.triplet === localTriplet)
  if (!localPlat) {
    throw new Error(
      `--verify-local requires staged artifact for current host (${localTriplet}).`,
    )
  }

  const coreTgz = staged.core.tarball ?? packPackage(staged.core.dir, tarballsDir)
  const platTgz = localPlat.tarball ?? packPackage(localPlat.dir, tarballsDir)

  const scratch = mkdtempSync(join(tmpdir(), 'morphize-release-verify-'))
  try {
    const coreInstallDir = join(scratch, 'node_modules', ...staged.core.name.split('/'))
    const platInstallDir = join(scratch, 'node_modules', ...localPlat.name.split('/'))
    mkdirSync(coreInstallDir, { recursive: true })
    mkdirSync(platInstallDir, { recursive: true })

    execFileSync('tar', ['-xzf', coreTgz, '--strip-components=1', '-C', coreInstallDir])
    execFileSync('tar', ['-xzf', platTgz, '--strip-components=1', '-C', platInstallDir])

    assertNoNodeFiles(coreInstallDir)

    const dbPath = join(scratch, 'smoke.db')
    const script = `
      import assert from 'node:assert/strict'
      import { MorphizeEngine, staticProtocol } from ${JSON.stringify(staged.core.name)}
      const engine = await MorphizeEngine.open(${JSON.stringify(dbPath)})
      await engine.ensureContext('smoke-ctx')
      const ingest = await engine.ingestObservations('smoke-ctx', [{
        externalId: 'u-1',
        hostSeq: 1,
        turn: 1,
        kind: 'user_message',
        body: 'Apollo requires RBAC 权限校验 and instant rollback.',
      }])
      assert.equal(ingest.insertedCount, 1)
      const tx = await engine.applyContextTx(
        'smoke-ctx',
        '(context-tx (base-version 0) (reason "smoke") (derive f1 (from @e1) (fact "Apollo RBAC")) (retire @e1))',
      )
      assert.equal(tx.newVersion, 1)
      const proj = await engine.project('smoke-ctx', { turn: 2, tokenBudget: 24000 })
      assert.match(proj.renderedSexpr, /Apollo RBAC/)
      const recall = await engine.recall('smoke-ctx', { mode: 'search', query: '权限' })
      assert.equal(recall.hits.length, 1)
      assert.match(staticProtocol(), /morphize-protocol/)
      await engine.close()
    `

    const cleanEnv = { ...process.env }
    delete cleanEnv.MORPHIZE_NATIVE_PATH

    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: scratch,
      env: cleanEnv,
      stdio: 'pipe',
    })
    console.log(
      `Isolated optionalDependencies smoke test passed for ${staged.core.name} + ${localPlat.name}`,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const here = dirname(fileURLToPath(import.meta.url))
  const repoRoot = resolve(here, '..')
  const coreSrcDir = join(repoRoot, 'packages', 'morphize-node')
  const dshSrcDir = join(repoRoot, 'packages', 'dsh-plugin')
  const openclawSrcDir = join(repoRoot, 'packages', 'openclaw-plugin')
  const rootLicense = join(repoRoot, 'LICENSE')

  const coreOrigPkg = readJson(join(coreSrcDir, 'package.json'))
  const dshOrigPkg = readJson(join(dshSrcDir, 'package.json'))
  const openclawOrigPkg = readJson(join(openclawSrcDir, 'package.json'))

  const version = opts.version ?? coreOrigPkg.version
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid release version "${version}". Expected semver like "0.1.0".`)
  }

  const origCoreName = coreOrigPkg.name
  const coreName = rewriteScopedName(origCoreName, opts.scope)
  const dshName = rewriteScopedName(dshOrigPkg.name, opts.scope)
  const openclawName = rewriteScopedName(openclawOrigPkg.name, opts.scope)
  const coreDepRange = version.includes('-') ? version : `^${version}`

  const dshEntry = join(dshSrcDir, 'lib', 'index.js')
  const dshClient = join(dshSrcDir, 'lib', 'client.js')
  if (!existsSync(dshEntry) || !existsSync(dshClient)) {
    throw new Error(
      `Missing built @morphize/dsh outputs (${dshEntry} / ${dshClient}). Run "pnpm build" first.`,
    )
  }
  const openclawEntry = join(openclawSrcDir, 'dist', 'index.js')
  const openclawManifest = join(openclawSrcDir, 'openclaw.plugin.json')
  if (!existsSync(openclawEntry) || !existsSync(openclawManifest)) {
    throw new Error(
      `Missing built @morphize/openclaw outputs (${openclawEntry} / ${openclawManifest}). Run "pnpm build" first.`,
    )
  }

  const artifacts = collectArtifacts(opts, repoRoot)

  const outDir = opts.outDir ? resolve(opts.outDir) : join(repoRoot, 'dist-release')
  rmSync(outDir, { recursive: true, force: true })
  const platformsOutDir = join(outDir, 'platforms')
  const coreOutDir = join(outDir, 'core')
  const dshOutDir = join(outDir, 'dsh')
  const openclawOutDir = join(outDir, 'openclaw')
  const tarballsDir = join(outDir, 'tarballs')
  mkdirSync(platformsOutDir, { recursive: true })
  mkdirSync(coreOutDir, { recursive: true })
  mkdirSync(dshOutDir, { recursive: true })
  mkdirSync(openclawOutDir, { recursive: true })

  const staged = {
    version,
    coreName,
    dshName,
    openclawName,
    platforms: [],
    core: { name: coreName, dir: coreOutDir, tarball: null },
    dsh: { name: dshName, dir: dshOutDir, tarball: null },
    openclaw: { name: openclawName, dir: openclawOutDir, tarball: null },
    publishOrder: [],
  }

  // 1. Stage platform native packages
  for (const triplet of ALL_TRIPLETS) {
    const srcNode = artifacts.get(triplet)
    if (!srcNode) continue
    const meta = PLATFORM_META[triplet]
    const platName = `${coreName}-${triplet}`
    const platDir = join(platformsOutDir, triplet)
    mkdirSync(platDir, { recursive: true })

    const nodeFilename = `morphize_node.${triplet}.node`
    cpSync(srcNode, join(platDir, nodeFilename))
    cpSync(rootLicense, join(platDir, 'LICENSE'))
    writeFileSync(
      join(platDir, 'README.md'),
      `# \`${platName}\`\n\nPrebuilt native addon (\`${triplet}\`) for [\`${coreName}\`](https://github.com/morphz-ai/morphize).\n`,
      'utf8',
    )

    const platPkg = {
      name: platName,
      version,
      description: `Prebuilt native addon for ${coreName} (${triplet})`,
      main: nodeFilename,
      os: [meta.os],
      cpu: [meta.cpu],
      ...(meta.libc ? { libc: [meta.libc] } : {}),
      files: [nodeFilename, 'README.md', 'LICENSE'],
      license: coreOrigPkg.license ?? 'MIT',
      repository: coreOrigPkg.repository,
      publishConfig: { access: 'public' },
    }
    writeJson(join(platDir, 'package.json'), platPkg)

    staged.platforms.push({ triplet, name: platName, dir: platDir, tarball: null })
  }

  // 2. Stage @morphize/core (pure JS + types + optionalDependencies, zero .node files)
  for (const file of ['index.mjs', 'loader.mjs', 'index.d.ts', 'README.md']) {
    cpSync(join(coreSrcDir, file), join(coreOutDir, file))
  }
  cpSync(
    existsSync(join(coreSrcDir, 'LICENSE')) ? join(coreSrcDir, 'LICENSE') : rootLicense,
    join(coreOutDir, 'LICENSE'),
  )
  assertNoNodeFiles(coreOutDir)

  const optionalDependencies = {}
  for (const triplet of ALL_TRIPLETS) {
    optionalDependencies[`${coreName}-${triplet}`] = version
  }
  const corePkg = {
    name: coreName,
    version,
    description: coreOrigPkg.description,
    type: coreOrigPkg.type,
    main: coreOrigPkg.main,
    types: coreOrigPkg.types,
    exports: coreOrigPkg.exports,
    files: ['index.mjs', 'loader.mjs', 'index.d.ts', 'README.md', 'LICENSE'],
    optionalDependencies,
    publishConfig: { access: 'public' },
    license: coreOrigPkg.license ?? 'MIT',
    repository: coreOrigPkg.repository,
  }
  writeJson(join(coreOutDir, 'package.json'), corePkg)

  // 3. Stage @morphize/dsh (resolve workspace:* -> published version)
  for (const entry of ['lib', 'src', 'cordis.patch.yml', 'README.md']) {
    cpSync(join(dshSrcDir, entry), join(dshOutDir, entry), { recursive: true })
  }
  cpSync(
    existsSync(join(dshSrcDir, 'LICENSE')) ? join(dshSrcDir, 'LICENSE') : rootLicense,
    join(dshOutDir, 'LICENSE'),
  )

  const dshDependencies = { ...(dshOrigPkg.dependencies ?? {}) }
  delete dshDependencies[origCoreName]
  dshDependencies[coreName] = coreDepRange

  const sortedDeps = Object.fromEntries(
    Object.entries(dshDependencies).sort(([a], [b]) => a.localeCompare(b)),
  )

  const dshPkg = {
    name: dshName,
    version,
    description: dshOrigPkg.description,
    type: dshOrigPkg.type,
    main: dshOrigPkg.main,
    types: dshOrigPkg.types,
    exports: dshOrigPkg.exports,
    files: dshOrigPkg.files,
    publishConfig: { access: 'public' },
    license: dshOrigPkg.license ?? 'MIT',
    repository: dshOrigPkg.repository,
    engines: dshOrigPkg.engines,
    dsh: dshOrigPkg.dsh,
    dependencies: sortedDeps,
    peerDependencies: dshOrigPkg.peerDependencies,
  }
  writeJson(join(dshOutDir, 'package.json'), dshPkg)

  // 4. Stage @morphize/openclaw (resolve workspace:* -> published version)
  for (const entry of ['dist', 'openclaw.plugin.json', 'README.md']) {
    cpSync(join(openclawSrcDir, entry), join(openclawOutDir, entry), { recursive: true })
  }
  cpSync(
    existsSync(join(openclawSrcDir, 'LICENSE')) ? join(openclawSrcDir, 'LICENSE') : rootLicense,
    join(openclawOutDir, 'LICENSE'),
  )

  const openclawDeps = { ...(openclawOrigPkg.dependencies ?? {}) }
  delete openclawDeps[origCoreName]
  openclawDeps[coreName] = coreDepRange

  const sortedOpenclawDeps = Object.fromEntries(
    Object.entries(openclawDeps).sort(([a], [b]) => a.localeCompare(b)),
  )

  const openclawPkg = {
    name: openclawName,
    version,
    description: openclawOrigPkg.description,
    type: openclawOrigPkg.type,
    main: openclawOrigPkg.main,
    types: openclawOrigPkg.types,
    exports: openclawOrigPkg.exports,
    files: openclawOrigPkg.files,
    publishConfig: { access: 'public' },
    license: openclawOrigPkg.license ?? 'MIT',
    repository: openclawOrigPkg.repository,
    keywords: openclawOrigPkg.keywords,
    openclaw: openclawOrigPkg.openclaw,
    dependencies: sortedOpenclawDeps,
    peerDependencies: openclawOrigPkg.peerDependencies,
    peerDependenciesMeta: openclawOrigPkg.peerDependenciesMeta,
  }
  writeJson(join(openclawOutDir, 'package.json'), openclawPkg)

  if (opts.pack) {
    mkdirSync(tarballsDir, { recursive: true })
    for (const plat of staged.platforms) {
      plat.tarball = packPackage(plat.dir, tarballsDir)
    }
    staged.core.tarball = packPackage(staged.core.dir, tarballsDir)
    staged.dsh.tarball = packPackage(staged.dsh.dir, tarballsDir)
    staged.openclaw.tarball = packPackage(staged.openclaw.dir, tarballsDir)
    verifyTarballs(staged, version)
    console.log(`Packed and verified ${staged.platforms.length + 3} tarballs in ${tarballsDir}`)
  }

  if (opts.verifyLocal) {
    mkdirSync(tarballsDir, { recursive: true })
    runIsolatedSmokeTest(staged, tarballsDir)
  }

  staged.publishOrder = [
    ...staged.platforms.map((p) => ({ kind: 'platform', triplet: p.triplet, name: p.name, dir: p.dir, tarball: p.tarball })),
    { kind: 'core', name: staged.core.name, dir: staged.core.dir, tarball: staged.core.tarball },
    { kind: 'dsh', name: staged.dsh.name, dir: staged.dsh.dir, tarball: staged.dsh.tarball },
    { kind: 'openclaw', name: staged.openclaw.name, dir: staged.openclaw.dir, tarball: staged.openclaw.tarball },
  ]

  writeJson(join(outDir, 'manifest.json'), staged)
  console.log(`Staged release ${version} (${staged.platforms.length} platform package(s)) -> ${outDir}`)
}

main()
