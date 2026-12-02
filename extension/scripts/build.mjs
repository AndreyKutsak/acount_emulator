// Копіює deepseek-driver (ES-модуль + WASM для PoW) з node_modules у vendor/,
// бо розширення Chrome вантажить файли напряму, без бандлера.
import { cpSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'node_modules', 'deepseek-driver', 'dist')
const out = join(root, 'vendor')
mkdirSync(out, { recursive: true })
for (const f of ['deepseek-driver.es.js', 'sha3_wasm_bg.wasm']) {
  cpSync(join(dist, f), join(out, f))
  console.log('vendor/' + f)
}
