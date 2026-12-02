import './worker-patch.js'
import { DeepSeekDriver, autoDiscover } from './vendor/deepseek-driver.es.js'
import { explainError, isAuthError } from './errors.js'
const $ = (id) => document.getElementById(id)
const log = $('log'), promptEl = $('prompt'), sendBtn = $('send')

const driver = new DeepSeekDriver({
  wasmUrl: chrome.runtime.getURL('vendor/sha3_wasm_bg.wasm'),
  skipApiDiscover: true, // у розширенні токен беремо зі сховища / cookie, а не з API сторінки
})

let session = null       // { id }
let parentId = null      // id останньої відповіді, щоб розмова мала контекст
let busy = false
let hasToken = false

function setStatus(text, kind) {
  const el = $('status')
  el.textContent = text
  el.className = 'status' + (kind ? ' ' + kind : '')
}

async function checkAccount() {
  const cred = await autoDiscover({ skipApi: true })
  hasToken = !!cred
  if (cred) driver.setToken(cred.token)
  $('setup').hidden = hasToken
  $('empty').hidden = !hasToken || log.querySelector('.msg') !== null
  setStatus(hasToken ? 'Акаунт підключено' : 'Немає токена', hasToken ? 'ok' : 'bad')
  sendBtn.disabled = !hasToken || busy
  return hasToken
}

function scrollDown() { log.scrollTop = log.scrollHeight }

function addUser(text) {
  $('empty').hidden = true
  const m = document.createElement('div')
  m.className = 'msg user'
  const b = document.createElement('div')
  b.className = 'body'
  b.textContent = text
  m.append(b)
  log.append(m)
  scrollDown()
}

function addBot() {
  const m = document.createElement('div')
  m.className = 'msg bot'
  const think = document.createElement('details')
  think.className = 'think live'
  think.hidden = true
  const sum = document.createElement('summary')
  sum.textContent = 'Думає…'
  const thinkText = document.createElement('div')
  thinkText.className = 'text'
  think.append(sum, thinkText)
  const answer = document.createElement('div')
  answer.className = 'answer'
  const sources = document.createElement('div')
  sources.className = 'sources'
  sources.hidden = true
  m.append(think, answer, sources)
  log.append(m)
  return { m, think, sum, thinkText, answer, sources }
}

async function send(text) {
  busy = true
  sendBtn.disabled = true
  addUser(text)
  const ui = addBot()
  let thinkStart = 0, thinkDone = false
  const finishThinking = () => {
    if (!thinkStart || thinkDone) return
    thinkDone = true
    ui.think.classList.remove('live')
    ui.think.open = false
    ui.sum.textContent = `Думала ${Math.max(1, Math.round((Date.now() - thinkStart) / 1000))} с`
  }
  try {
    if (!session) session = await driver.createSession()
    const stream = driver.sendMessage({
      chatSessionId: session.id,
      prompt: text,
      parentMessageId: parentId,
      modelType: $('opt-model').value,
      thinkingEnabled: $('opt-think').checked,
      searchEnabled: $('opt-search').checked,
    })
    for await (const ev of stream) {
      if (ev.type === 'ready') {
        parentId = ev.responseMessageId
      } else if (ev.type === 'thinking') {
        if (!thinkStart) { thinkStart = Date.now(); ui.think.hidden = false; ui.think.open = true }
        ui.thinkText.textContent += ev.content
        ui.thinkText.scrollTop = ui.thinkText.scrollHeight
      } else if (ev.type === 'response') {
        finishThinking()
        ui.answer.textContent += ev.content
      } else if (ev.type === 'search' && ev.results?.length) {
        ui.sources.hidden = false
        ui.sources.replaceChildren('Джерела: ')
        ev.results.slice(0, 5).forEach((r, i) => {
          const a = document.createElement('a')
          a.href = r.url; a.target = '_blank'; a.rel = 'noopener'
          a.textContent = r.title || r.url
          if (i) ui.sources.append(', ')
          ui.sources.append(a)
        })
      }
      scrollDown()
    }
    finishThinking()
    if (!ui.answer.textContent) ui.answer.textContent = '(порожня відповідь)'
  } catch (err) {
    finishThinking()
    ui.m.classList.add('err')
    const authProblem = isAuthError(err)
    ui.answer.textContent = authProblem ? explainError(err) : 'Не вдалося отримати відповідь: ' + explainError(err)
    if (authProblem) { await chrome.storage.local.remove('deepseekToken'); await checkAccount() }
  } finally {
    busy = false
    sendBtn.disabled = !hasToken
    promptEl.focus()
    scrollDown()
  }
}

function autosize() {
  promptEl.style.height = 'auto'
  promptEl.style.height = promptEl.scrollHeight + 2 + 'px'
}
promptEl.addEventListener('input', autosize)
promptEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('composer').requestSubmit() }
})
$('composer').addEventListener('submit', (e) => {
  e.preventDefault()
  const text = promptEl.value.trim()
  if (!text || busy || !hasToken) return
  promptEl.value = ''
  autosize()
  send(text)
})
$('new-chat').addEventListener('click', () => {
  if (busy) return
  session = null; parentId = null
  log.querySelectorAll('.msg').forEach((n) => n.remove())
  $('empty').hidden = !hasToken
  promptEl.focus()
})
$('recheck').addEventListener('click', checkAccount)
chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'local' && c.deepseekToken && !hasToken) checkAccount()
})

checkAccount().then(() => promptEl.focus())
