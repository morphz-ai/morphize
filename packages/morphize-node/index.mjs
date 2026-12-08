import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const binaryName = `morphize_node.${process.platform}-${process.arch}.node`
const binaryPath = join(here, binaryName)

if (!existsSync(binaryPath)) {
  throw new Error(
    `Missing native addon "${binaryPath}". Run "pnpm --filter @morphize/core build" first.`,
  )
}

const nativeBinding = require(binaryPath)

export const MorphizeEngine = nativeBinding.MorphizeEngine
export const staticProtocol = nativeBinding.staticProtocol
export const contextTxToolSpecJson = nativeBinding.contextTxToolSpecJson
export const recallToolSpecJson = nativeBinding.recallToolSpecJson
export default nativeBinding
