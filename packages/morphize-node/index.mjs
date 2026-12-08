import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadNativeBinding } from './loader.mjs'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))

const nativeBinding = loadNativeBinding({ here, requireFn: require })

export const MorphizeEngine = nativeBinding.MorphizeEngine
export const staticProtocol = nativeBinding.staticProtocol
export const contextTxToolSpecJson = nativeBinding.contextTxToolSpecJson
export const recallToolSpecJson = nativeBinding.recallToolSpecJson
export default nativeBinding
