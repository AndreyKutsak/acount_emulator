// Невидима (offscreen) сторінка: міст між Python-агентами (automation/bridge.py, /deepseek/*) і DeepSeek.
// Довгим опитом бере запит від моста, виконує його через deepseek-driver (з PoW у воркері) і повертає текст.
// Сторінка offscreen не має chrome.storage, тому токен і адресу моста питає в background.js.
import './worker-patch.js'
import { DeepSeekDriver } from './vendor/deepseek-driver.es.js'
import { explainError } from './errors.js'

const HEADERS = { 'X-DeepSeek-Relay': '1' }   // без нього міст відповідає 403 (захист від чужих сайтів)
const JOB_TIMEOUT_MS = 290_000
const RETRY_MS = 4000

const driver = new DeepSeekDriver({
  wasmUrl: chrome.runtime.getURL('vendor/sha3_wasm_bg.wasm'),
  skipApiDiscover: true,
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Модель з Python -> режим веб-чату DeepSeek
function modeFor(model) {
  if (model === 'deepseek-expert') return { modelType: 'expert', thinkingEnabled: false }
  if (model === 'deepseek-reasoner') return { modelType: 'default', thinkingEnabled: true }
  return { modelType: 'default', thinkingEnabled: false }
}

async function runJob(job, token) {
  if (!token) throw new Error('немає токена DeepSeek: увійдіть на chat.deepseek.com і надішліть там повідомлення')
  driver.setToken(token)
  const session = await driver.createSession()
  try {
    const answer = driver.chat(session.id, job.prompt, { ...modeFor(job.model), searchEnabled: false })
    let timer
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('DeepSeek не відповів вчасно')), JOB_TIMEOUT_MS) })
    try {
      const { response } = await Promise.race([answer, timeout])
      return response
    } finally {
      clearTimeout(timer)
    }
  } finally {
    // не засмічуємо історію чатів акаунта службовими розмовами агента
    driver.deleteSession(session.id).catch(() => {})
  }
}

async function report(base, id, body) {
  await fetch(`${base}/deepseek/result/${id}`, {
    method: 'POST', headers: { ...HEADERS, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}

async function loop() {
  for (;;) {
    let cfg
    try {
      cfg = await chrome.runtime.sendMessage({ type: 'relay-config' })
      const res = await fetch(`${cfg.relayUrl}/deepseek/next`, { headers: HEADERS })
      if (res.status === 204) continue
      if (!res.ok) throw new Error('міст відповів ' + res.status)
      const job = await res.json()
      try {
        await report(cfg.relayUrl, job.id, { text: await runJob(job, cfg.token) })
      } catch (err) {
        await report(cfg.relayUrl, job.id, { error: explainError(err) })
      }
    } catch {
      await sleep(RETRY_MS)   // міст не запущений або background ще прокидається
    }
  }
}

loop()
