import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const packageDir = resolve(__dirname, '..')
const entryPoint = resolve(packageDir, 'src/client/index.tsx')
const cssPath = resolve(packageDir, 'src/client/morphize.css')
const outFile = resolve(packageDir, 'lib/client.js')

async function main() {
  const [buildResult, cssText] = await Promise.all([
    esbuild.build({
      entryPoints: [entryPoint],
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'browser',
      target: ['es2022'],
      jsx: 'automatic',
      external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/*'],
    }),
    readFile(cssPath, 'utf8'),
  ])

  if (buildResult.errors.length > 0) {
    const messages = buildResult.errors.map((err) => err.text).join('\n')
    throw new Error(`esbuild client build failed:\n${messages}`)
  }

  const output = buildResult.outputFiles?.[0]
  if (!output) {
    throw new Error('esbuild produced no client output file')
  }

  const wrapped = `window.__ModuleLoader__.load({
  id: '@morphize/dsh',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    ${output.text}
    return module.exports;
  },
  meta: () => ({
    stylesheets: {
      'src/client/morphize.css': {
        text: () => ${JSON.stringify(cssText)}
      }
    }
  })
});
`

  await mkdir(dirname(outFile), { recursive: true })
  await writeFile(outFile, wrapped, 'utf8')
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
