import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const TARGET_TO_TRIPLET = {
  'aarch64-apple-darwin': 'darwin-arm64',
  'x86_64-apple-darwin': 'darwin-x64',
  'x86_64-unknown-linux-gnu': 'linux-x64-gnu',
  'aarch64-unknown-linux-gnu': 'linux-arm64-gnu',
  'x86_64-pc-windows-msvc': 'win32-x64-msvc',
}

function parseArgs(argv) {
  const opts = {
    release: false,
    target: null,
    triplet: null,
    outDir: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--release') {
      opts.release = true
    } else if (arg === '--target') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --target')
      opts.target = value
    } else if (arg === '--triplet') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --triplet')
      opts.triplet = value
    } else if (arg === '--out-dir') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --out-dir')
      opts.outDir = value
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return opts
}

function resolveLibraryFilename(rustTarget, platform = process.platform) {
  if (rustTarget) {
    if (rustTarget.includes('apple-darwin')) return 'libmorphize_node.dylib'
    if (rustTarget.includes('linux')) return 'libmorphize_node.so'
    if (rustTarget.includes('windows')) return 'morphize_node.dll'
    throw new Error(`Unsupported Rust target for library filename: ${rustTarget}`)
  }
  if (platform === 'darwin') return 'libmorphize_node.dylib'
  if (platform === 'linux') return 'libmorphize_node.so'
  if (platform === 'win32') return 'morphize_node.dll'
  throw new Error(`Unsupported platform: ${platform}`)
}

const opts = parseArgs(process.argv.slice(2))
const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const workspaceRoot = resolve(pkgRoot, '../..')
const profileDir = opts.release ? 'release' : 'debug'

const libName = resolveLibraryFilename(opts.target)
const src = opts.target
  ? join(workspaceRoot, 'target', opts.target, profileDir, libName)
  : join(workspaceRoot, 'target', profileDir, libName)

if (!existsSync(src)) {
  throw new Error(`Native build artifact not found: ${src}`)
}

const resolvedTriplet =
  opts.triplet ??
  (opts.target ? TARGET_TO_TRIPLET[opts.target] : null)

if (opts.target && !resolvedTriplet) {
  throw new Error(
    `Cannot infer platform triplet for Rust target "${opts.target}". Pass --triplet explicitly.`,
  )
}

const destName = resolvedTriplet
  ? `morphize_node.${resolvedTriplet}.node`
  : `morphize_node.${process.platform}-${process.arch}.node`
const outDir = opts.outDir ? resolve(opts.outDir) : pkgRoot
mkdirSync(outDir, { recursive: true })
const dest = join(outDir, destName)

// Unlink first so macOS gets a fresh inode instead of invalidating the cached Mach-O code signature.
rmSync(dest, { force: true })
copyFileSync(src, dest)
console.log(`Copied ${src} -> ${dest}`)
