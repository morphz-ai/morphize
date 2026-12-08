import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const workspaceRoot = resolve(pkgRoot, '../..')
const isRelease = process.argv.includes('--release')
const profileDir = isRelease ? 'release' : 'debug'

const candidates = {
  darwin: `libmorphize_node.dylib`,
  linux: `libmorphize_node.so`,
  win32: `morphize_node.dll`,
}

const libName = candidates[process.platform]
if (!libName) {
  throw new Error(`Unsupported platform: ${process.platform}`)
}

const src = join(workspaceRoot, 'target', profileDir, libName)
if (!existsSync(src)) {
  throw new Error(`Native build artifact not found: ${src}`)
}

const destName = `morphize_node.${process.platform}-${process.arch}.node`
const dest = join(pkgRoot, destName)
// Unlink first so macOS gets a fresh inode instead of invalidating the cached Mach-O code signature.
rmSync(dest, { force: true })
copyFileSync(src, dest)
console.log(`Copied ${src} -> ${dest}`)
