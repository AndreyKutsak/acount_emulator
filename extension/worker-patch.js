// CSP розширень (MV3) забороняє воркери з blob:, а deepseek-driver робить саме так для PoW.
// Підміняємо їх на pow-worker.js - той самий код, але файлом розширення.
// Імпортується першим у chat.js і relay.js, до першого використання драйвера.
const NativeWorker = globalThis.Worker

globalThis.Worker = function (url, options) {
  if (String(url).startsWith('blob:')) return new NativeWorker(chrome.runtime.getURL('pow-worker.js'))
  return new NativeWorker(url, options)
}
