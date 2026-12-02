// Код підтвердження з листа: пошук у скриньці по IMAP (imapflow + mailparser).
//
// Підтримуються поширені пошти (див. PROVIDERS); для іншої в записі реєстрації задається mail.host.
// Gmail/Yahoo/iCloud не пускають по IMAP зі звичайним паролем - потрібен пароль застосунку.
// Шукаємо лише у «Вхідних» і лише в листах від платформи (Instagram/Threads/Meta), надісланих
// після `since`, щоб не взяти старий код. Лист у «Спамі» не бачимо - тоді код вводять вручну.

const PROVIDERS = {
  "gmail.com": "imap.gmail.com",
  "googlemail.com": "imap.gmail.com",
  "outlook.com": "outlook.office365.com",
  "hotmail.com": "outlook.office365.com",
  "live.com": "outlook.office365.com",
  "yahoo.com": "imap.mail.yahoo.com",
  "icloud.com": "imap.mail.me.com",
  "me.com": "imap.mail.me.com",
  "ukr.net": "imap.ukr.net",
  "mail.ru": "imap.mail.ru",
  "yandex.com": "imap.yandex.com",
  "yandex.ru": "imap.yandex.com",
};

const SENDER_RE = /instagram|threads|facebookmail|metamail|meta\.com/i;
const MAX_MESSAGES = 15;

// Налаштування IMAP із запису (пароль уже розшифрований). null - скринька не налаштована.
function resolveImap(email, mail = {}, password = "") {
  if (!password) return null;
  const domain = String(email || "").split("@")[1]?.toLowerCase() || "";
  const host = mail.host || PROVIDERS[domain];
  if (!host) return null;
  return {
    host,
    port: Number(mail.port) || 993,
    secure: mail.secure !== false,
    user: mail.user || email,
    pass: password,
  };
}

// Код із теми чи тексту листа. Тема Instagram: "123456 is your Instagram code".
function extractCode(subject = "", text = "") {
  const fromSubject = String(subject).match(/(?<!\d)(\d{6})(?!\d)/);
  if (fromSubject) return fromSubject[1];
  const body = String(text);
  const near = body.match(/(?:code|код)[^\d]{0,40}(\d{4,8})(?!\d)/i);
  if (near) return near[1];
  const any = body.match(/(?<!\d)(\d{6})(?!\d)/);
  return any ? any[1] : null;
}

function defaultClient(cfg) {
  const { ImapFlow } = require("imapflow");
  return new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: cfg.pass },
    logger: false,
  });
}

async function defaultParse(source) {
  const { simpleParser } = require("mailparser");
  return simpleParser(source);
}

// Найсвіжіший код із листа від платформи, отриманого не раніше `since`. null - ще не прийшов.
// Помилки з'єднання/входу кидаємо з пояснювальним текстом.
async function findCode(cfg, { since, createClient = defaultClient, parse = defaultParse } = {}) {
  const sinceDate = new Date(since || Date.now() - 10 * 60 * 1000);
  const client = createClient(cfg);
  client.on?.("error", () => {});   // помилки сокета приходять і з connect(), і подією - не валимо процес
  try {
    await client.connect();
  } catch (err) {
    const msg = err?.authenticationFailed
      ? "IMAP: пошта відхилила вхід (для Gmail/Yahoo/iCloud потрібен пароль застосунку)"
      : `IMAP: не вдалося підключитись до ${cfg.host}: ${err.message}`;
    throw new Error(msg);
  }
  let lock;
  try {
    lock = await client.getMailboxLock("INBOX");
    const uids = (await client.search({ since: sinceDate }, { uid: true })) || [];
    for (const uid of [...uids].reverse().slice(0, MAX_MESSAGES)) {
      const msg = await client.fetchOne(uid, { envelope: true, source: true, internalDate: true }, { uid: true });
      if (!msg || new Date(msg.internalDate) < sinceDate) continue;
      const from = (msg.envelope?.from || []).map((a) => a.address || "").join(" ");
      if (!SENDER_RE.test(from)) continue;
      const parsed = await parse(msg.source);
      const code = extractCode(parsed.subject || msg.envelope?.subject, parsed.text);
      if (code) return code;
    }
    return null;
  } finally {
    lock?.release();
    await client.logout().catch(() => {});
  }
}

module.exports = { PROVIDERS, SENDER_RE, resolveImap, extractCode, findCode };
