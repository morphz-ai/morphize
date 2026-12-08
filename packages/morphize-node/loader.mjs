import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const PREBUILT_TARGETS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64-gnu',
  'linux-arm64-gnu',
  'win32-x64-msvc',
]

export function detectLibc({
  platform = process.platform,
  report = process.report,
  readFile = readFileSync,
} = {}) {
  if (platform !== 'linux') {
    return null
  }
  if (typeof report?.getReport === 'function') {
    try {
      const rep = report.getReport()
      const header = rep?.header
      if (header) {
        if (typeof header.glibcVersionRuntime === 'string' && header.glibcVersionRuntime.length > 0) {
          return 'glibc'
        }
        return 'musl'
      }
    } catch {
      // Fall back to /usr/bin/ldd inspection when process.report is restricted
    }
  }
  try {
    const ldd = readFile('/usr/bin/ldd', 'utf8')
    if (ldd.includes('musl')) {
      return 'musl'
    }
  } catch {
    // Ignore when /usr/bin/ldd is absent
  }
  return 'glibc'
}

export function resolvePlatformTriplet({
  platform = process.platform,
  arch = process.arch,
  libc,
} = {}) {
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'darwin-arm64'
    if (arch === 'x64') return 'darwin-x64'
    return null
  }
  if (platform === 'linux') {
    const resolvedLibc = libc ?? detectLibc({ platform })
    if (arch === 'x64') {
      return resolvedLibc === 'musl' ? 'linux-x64-musl' : 'linux-x64-gnu'
    }
    if (arch === 'arm64') {
      return resolvedLibc === 'musl' ? 'linux-arm64-musl' : 'linux-arm64-gnu'
    }
    return null
  }
  if (platform === 'win32') {
    if (arch === 'x64') return 'win32-x64-msvc'
    return null
  }
  return null
}

function readPackageName(here, readFile = readFileSync) {
  try {
    const raw = readFile(join(here, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw)
    if (typeof parsed?.name === 'string' && parsed.name.length > 0) {
      return parsed.name
    }
  } catch {
    // Fall back to default package name
  }
  return '@morphize/core'
}

function isModuleNotFound(err) {
  if (!err || typeof err !== 'object') return false
  if (err.code === 'MODULE_NOT_FOUND' || err.code === 'ERR_MODULE_NOT_FOUND') {
    return true
  }
  return typeof err.message === 'string' && err.message.startsWith('Cannot find module ')
}

export function loadNativeBinding({
  here,
  requireFn,
  packageName,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  libc,
  exists = existsSync,
  readFile = readFileSync,
} = {}) {
  if (!here) {
    throw new Error('loadNativeBinding requires "here" directory')
  }
  if (typeof requireFn !== 'function') {
    throw new Error('loadNativeBinding requires "requireFn"')
  }

  const pkgName = packageName ?? readPackageName(here, readFile)
  const resolvedLibc = libc ?? detectLibc({ platform, readFile })
  const triplet = resolvePlatformTriplet({ platform, arch, libc: resolvedLibc })

  const envPath = env?.MORPHIZE_NATIVE_PATH?.trim()
  if (envPath) {
    if (!exists(envPath)) {
      throw new Error(
        `MORPHIZE_NATIVE_PATH points to "${envPath}", which does not exist.`,
      )
    }
    try {
      return requireFn(envPath)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      throw new Error(
        `Failed to load native addon from MORPHIZE_NATIVE_PATH="${envPath}": ${reason}`,
        { cause: err },
      )
    }
  }

  const checkedPaths = []
  const localCandidates = []
  if (triplet) {
    localCandidates.push(join(here, `morphize_node.${triplet}.node`))
  }
  const legacyCandidate = join(here, `morphize_node.${platform}-${arch}.node`)
  if (!localCandidates.includes(legacyCandidate)) {
    localCandidates.push(legacyCandidate)
  }

  const loadErrors = []
  for (const candidate of localCandidates) {
    checkedPaths.push(candidate)
    if (exists(candidate)) {
      try {
        return requireFn(candidate)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        loadErrors.push(`${candidate}: ${reason}`)
      }
    }
  }

  let optionalPkgName = null
  if (triplet && PREBUILT_TARGETS.includes(triplet)) {
    optionalPkgName = `${pkgName}-${triplet}`
    try {
      return requireFn(optionalPkgName)
    } catch (err) {
      if (!isModuleNotFound(err)) {
        const reason = err instanceof Error ? err.message : String(err)
        loadErrors.push(`${optionalPkgName}: ${reason}`)
      }
    }
  }

  const envDesc = resolvedLibc ? `${platform}/${arch} (${resolvedLibc})` : `${platform}/${arch}`
  const parts = [
    `Failed to load native addon for ${pkgName} on ${envDesc} (detected target: ${triplet ?? 'unsupported'}).`,
    `Checked local paths: ${checkedPaths.join(', ')}.`,
  ]
  if (optionalPkgName) {
    parts.push(`Checked prebuilt package: ${optionalPkgName}.`)
  }
  if (loadErrors.length > 0) {
    parts.push(`Underlying load error(s): ${loadErrors.join(' | ')}.`)
  }
  parts.push(
    `Supported prebuilt targets: ${PREBUILT_TARGETS.join(', ')}.`,
    `To build from source, run "pnpm --filter ${pkgName} build" (or set MORPHIZE_NATIVE_PATH).`,
  )
  throw new Error(parts.join(' '))
}
