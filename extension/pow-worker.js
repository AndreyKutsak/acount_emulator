// Воркер для PoW. deepseek-driver створює такий самий воркер з blob:-URL, але CSP розширень
// Manifest V3 це забороняє, тому chat.js підміняє Worker на цей файл (протокол повідомлень той самий).
let wasmExports = null
let loadedWasmUrl = null

async function ensureWasm(url) {
  if (wasmExports && loadedWasmUrl === url) return
  loadedWasmUrl = url
  try {
    const resp = await fetch(url)
    const buf = await resp.arrayBuffer()
    const { instance } = await WebAssembly.instantiate(buf, {})
    wasmExports = instance.exports
  } catch (e) {
    wasmExports = null
  }
}

function writeStr(str, exp) {
  const bytes = new TextEncoder().encode(str)
  const ptr = exp.__wbindgen_export_0(bytes.length, 1)
  new Uint8Array(exp.memory.buffer).set(bytes, ptr)
  return [ptr, bytes.length]
}

function solveWithWasm(challengeHex, salt, expireAt, difficulty) {
  const exp = wasmExports
  const prefix = salt + '_' + expireAt + '_'
  const retptr = exp.__wbindgen_add_to_stack_pointer(-16)
  try {
    const [p1, l1] = writeStr(challengeHex, exp)
    const [p2, l2] = writeStr(prefix, exp)
    exp.wasm_solve(retptr, p1, l1, p2, l2, difficulty)
    const view = new DataView(exp.memory.buffer)
    const flag = view.getInt32(retptr + 0, true)
    const answer = view.getFloat64(retptr + 8, true)
    if (flag === 0) throw new Error('PoW: WASM не знайшов розв’язку')
    return answer
  } finally {
    exp.__wbindgen_add_to_stack_pointer(16)
  }
}

self.addEventListener('message', async (e) => {
  const { challengeHex, salt, expireAt, difficulty, wasmUrl } = e.data
  try {
    if (wasmUrl) await ensureWasm(wasmUrl)
    if (!wasmExports) throw new Error('WASM не завантажився')
    self.postMessage({ answer: solveWithWasm(challengeHex, salt, expireAt, difficulty) })
  } catch (err) {
    self.postMessage({ answer: -1, error: err instanceof Error ? err.message : String(err) })
  }
})
