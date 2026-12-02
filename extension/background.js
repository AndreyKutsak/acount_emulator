// Service worker: ловить токен із запитів сторінки chat.deepseek.com і кешує його
// в chrome.storage.local, звідки його беруть чат і міст. Сам токен нікуди, крім deepseek.com, не надсилається.
import { extractTokenFromRequestHeaders, cacheTokenToExtensionStorage } from './vendor/deepseek-driver.es.js'

const DEFAULT_RELAY_URL = 'http://127.0.0.1:8900'   // міст automation (ANDROID_BRIDGE_PORT)

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const token = extractTokenFromRequestHeaders(details.requestHeaders)
    if (token) cacheTokenToExtensionStorage(token)
  },
  { urls: ['https://chat.deepseek.com/api/*'] },
  ['requestHeaders'],
)

// Клік по іконці відкриває чат у вкладці (спливне вікно закрилося б посеред відповіді).
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('chat.html')
  const [existing] = await chrome.tabs.query({ url })
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true })
    await chrome.windows.update(existing.windowId, { focused: true })
  } else {
    await chrome.tabs.create({ url })
  }
})

// Міст до агентів: невидима сторінка relay.js (їй потрібні воркери для PoW, у service worker їх немає).
async function ensureRelayPage() {
  const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
  if (open.length) return
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: 'Фоновий зв’язок із локальним мостом automation і розв’язання PoW у воркері',
    })
  } catch (err) {
    if (!/single offscreen|already/i.test(String(err))) throw err   // гонка двох запусків - не помилка
  }
}
chrome.runtime.onInstalled.addListener(ensureRelayPage)
chrome.runtime.onStartup.addListener(ensureRelayPage)
ensureRelayPage()

// offscreen-сторінка не має chrome.storage: токен і адресу моста віддаємо їй повідомленням.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'relay-config') return false
  chrome.storage.local.get(['deepseekToken', 'relayUrl']).then((v) => {
    sendResponse({ token: v.deepseekToken || '', relayUrl: String(v.relayUrl || DEFAULT_RELAY_URL).replace(/\/+$/, '') })
  })
  return true
})
