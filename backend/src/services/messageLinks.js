// Посилання в тексті повідомлення: знайти, визначити, куди веде, і перевірити
// проти примітки чату (linkPolicy):
//   "telegram" - у чаті дозволені лише посилання на Telegram-групи;
//   "any"      - дозволене посилання на будь-який сайт.
// Тут лише розбір тексту, без звернень до Telegram. Чим насправді є @name або
// запрошення (група, канал, людина, бот, не існує), уточнює
// telegramService.inspectLinks; її відповідь передається сюди як `resolved`.

const POLICIES = ["telegram", "any"];
const POLICY_LABELS = {
  telegram: "Лише Telegram-групи",
  any: "Будь-який сайт",
};

const TELEGRAM_HOSTS = new Set(["t.me", "telegram.me", "telegram.dog"]);

// Службові адреси t.me/<щось>, що ведуть не на чат.
const SERVICE_PATHS = {
  addstickers: "набір стікерів",
  addemoji: "набір емодзі",
  addtheme: "тема оформлення",
  setlanguage: "мова інтерфейсу",
  share: "кнопка «поділитися»",
  proxy: "проксі-сервер",
  socks: "проксі-сервер",
  addlist: "папка з чатами",
  boost: "буст каналу",
  bg: "фон чату",
  login: "вхід у Telegram",
  invoice: "оплата",
  giftcode: "подарунковий код",
  confirmphone: "підтвердження номера",
  contact: "контакт",
  m: "службове посилання",
  iv: "миттєвий перегляд статті",
};

// Домени без http:// і www. упізнаються лише з цими закінченнями, інакше
// «файл.txt» чи «т.д» сприймались би як сайт.
const BARE_TLDS = [
  "com", "net", "org", "info", "biz", "io", "me", "ru", "ua", "online", "site", "top",
  "xyz", "shop", "store", "link", "ly", "gg", "app", "dev", "pro", "club", "co", "eu",
  "pl", "de", "uk", "us", "tv", "ai", "cc", "to", "su", "kz", "by", "fun", "live",
  "work", "space", "website", "news", "blog", "page",
];

// Символи, на яких посилання закінчується: пробіли, лапки, дужки spintax {a|b}.
const URL_CHARS = "[^\\s<>\"'«»{}|\\\\^`\\[\\]]";
const LINK_RE = new RegExp(
  [
    // 1. Зі схемою: https://..., tg://...
    `(?:https?|tg):\\/\\/${URL_CHARS}+`,
    // 2. www.example.com/...
    `\\bwww\\.${URL_CHARS}+`,
    // 3. t.me/name без схеми
    `(?<![\\w.@/-])(?:t\\.me|telegram\\.me|telegram\\.dog)\\/${URL_CHARS}*`,
    // 4. @username (але не пошта name@mail.com)
    `(?<![\\w@./-])@[A-Za-z0-9_]{2,40}(?![\\w@])`,
    // 5. example.ua/... без схеми (не частина пошти)
    `(?<![\\w@./-])[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\\.(?:${BARE_TLDS.join("|")})(?![\\w-])(?:\\/${URL_CHARS}*)?`,
  ].join("|"),
  "giu",
);

// Публічна назва Telegram: 4-32 символи, латиниця, цифри, «_», першою буква.
const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const INVITE_HASH_RE = /^[A-Za-z0-9_-]{10,}$/;

// Розділові знаки в кінці речення до посилання не належать.
function trimTail(raw) {
  let value = raw;
  for (;;) {
    const last = value.slice(-1);
    if (".,;:!?…".includes(last)) {
      value = value.slice(0, -1);
      continue;
    }
    // Закривна дужка лишається, лише якщо в посиланні є пара до неї.
    if (last === ")" && (value.match(/\(/g) || []).length < (value.match(/\)/g) || []).length) {
      value = value.slice(0, -1);
      continue;
    }
    return value;
  }
}

function invalid(raw, problem) {
  return { kind: "invalid", raw, problem };
}

function usernameProblem(name) {
  if (!name) return "немає назви групи після t.me/";
  if (!/^[A-Za-z0-9_]+$/.test(name)) return `«${name}»: у назві Telegram дозволені лише латиниця, цифри й «_»`;
  if (!/^[A-Za-z]/.test(name)) return `«${name}»: назва в Telegram починається з літери`;
  if (name.length < 4) return `«${name}»: назва в Telegram має щонайменше 4 символи`;
  if (name.length > 32) return `«${name}»: назва в Telegram не довша за 32 символи`;
  return null;
}

function publicLink(raw, username, extra = {}) {
  const problem = usernameProblem(username);
  if (problem) return invalid(raw, problem);
  return {
    kind: extra.postId ? "tg_post" : "tg_public",
    raw,
    username,
    url: `https://t.me/${username}${extra.postId ? `/${extra.postId}` : ""}`,
    looksLikeBot: /bot$/i.test(username),
    ...extra,
  };
}

function inviteLink(raw, hash) {
  if (!hash) return invalid(raw, "запрошення без коду після t.me/+");
  if (!INVITE_HASH_RE.test(hash)) return invalid(raw, "код запрошення пошкоджений або обрізаний");
  return { kind: "tg_invite", raw, hash, url: `https://t.me/+${hash}` };
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function classifyTelegramPath(raw, url) {
  const segments = url.pathname.split("/").filter(Boolean).map(safeDecode);
  const [first = "", second, third] = segments;
  if (!first) return invalid(raw, "немає назви групи після t.me/");
  if (first.startsWith("+")) {
    const rest = first.slice(1);
    // t.me/+380501234567 відкриває чат із людиною за номером телефону.
    if (/^\d{7,15}$/.test(rest)) {
      return { kind: "tg_other", raw, url: url.href, service: "номер телефону" };
    }
    return inviteLink(raw, rest);
  }
  const lower = first.toLowerCase();
  if (lower === "joinchat") return inviteLink(raw, second);
  if (lower === "c") {
    if (!/^\d+$/.test(second || "")) return invalid(raw, "посилання t.me/c/ без номера чату");
    return { kind: "tg_post", raw, url: url.href, private: true, postId: Number(third) || null };
  }
  // t.me/s/name - веб-перегляд публічного каналу.
  if (lower === "s") return publicLink(raw, second);
  if (SERVICE_PATHS[lower]) {
    return { kind: "tg_other", raw, url: url.href, service: SERVICE_PATHS[lower] };
  }
  // t.me/name/123 - пост; t.me/name/5/123 - повідомлення в темі форуму.
  const postId = /^\d+$/.test(third || "") ? Number(third) : /^\d+$/.test(second || "") ? Number(second) : null;
  return publicLink(raw, first, postId ? { postId } : {});
}

function classifyTg(raw) {
  // tg://resolve?domain=name[&post=5], tg://join?invite=hash
  const m = raw.match(/^tg:\/\/([a-z]+)\??(.*)$/i);
  const params = new URLSearchParams(m ? m[2] : "");
  const action = (m?.[1] || "").toLowerCase();
  if (action === "resolve") {
    const post = Number(params.get("post")) || null;
    return publicLink(raw, params.get("domain") || "", post ? { postId: post } : {});
  }
  if (action === "join") return inviteLink(raw, params.get("invite") || "");
  return { kind: "tg_other", raw, url: raw, service: "службове посилання Telegram" };
}

function hostProblem(host) {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null; // IP-адреса
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((l) => !l)) return "адреса сайту без домену (.com, .ua ...)";
  if (labels.some((l) => l.length > 63 || !/^[a-z0-9-]+$/i.test(l) || l.startsWith("-") || l.endsWith("-"))) {
    return "у назві сайту недозволені символи";
  }
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/i.test(tld)) return `«.${tld}» не схоже на доменну зону`;
  return null;
}

// Що це за посилання: { kind, raw, ... }, де kind -
//   tg_invite (запрошення), tg_public (@name / t.me/name), tg_post (пост),
//   tg_other (службове посилання Telegram), external (сторонній сайт), invalid.
function classifyLink(rawInput) {
  const raw = String(rawInput || "").trim();
  if (raw.startsWith("@")) return publicLink(raw, raw.slice(1), { mention: true });
  if (/^tg:\/\//i.test(raw)) return classifyTg(raw);
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return invalid(raw, "не вдалося розібрати посилання");
  }
  // URL переводить кирилицю в punycode; для перевірки домену цього досить.
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (TELEGRAM_HOSTS.has(host)) return classifyTelegramPath(raw, url);
  // name.t.me теж відкриває публічний чат.
  const sub = host.match(/^([a-z0-9_]+)\.(?:t\.me|telegram\.me)$/);
  if (sub) return publicLink(raw, sub[1]);
  const problem = hostProblem(host);
  if (problem) return invalid(raw, problem);
  return { kind: "external", raw, host, url: url.href };
}

// Усі посилання тексту по порядку, з позицією в тексті.
function extractLinks(text) {
  const out = [];
  for (const match of String(text || "").matchAll(LINK_RE)) {
    const raw = trimTail(match[0]);
    if (!raw) continue;
    out.push({ ...classifyLink(raw), start: match.index, end: match.index + raw.length });
  }
  return out;
}

const TELEGRAM_KINDS = new Set(["tg_invite", "tg_public", "tg_post", "tg_other"]);

function isTelegram(link) {
  return TELEGRAM_KINDS.has(link.kind);
}

// Ключ, під яким зберігається відповідь Telegram про посилання.
function resolveKey(link) {
  if (link.kind === "tg_invite") return `invite:${link.hash}`;
  if ((link.kind === "tg_public" || link.kind === "tg_post") && link.username) {
    return `user:${link.username.toLowerCase()}`;
  }
  return null;
}

const RESOLVED_LABELS = {
  group: "Telegram-група",
  supergroup: "Telegram-група",
  channel: "Telegram-канал",
  user: "людина",
  bot: "бот",
};

function describeResolved(info) {
  const label = RESOLVED_LABELS[info.type] || "чат";
  const title = info.title ? ` «${info.title}»` : "";
  const members = info.membersCount ? `, учасників: ${info.membersCount}` : "";
  return `${label}${title}${members}`;
}

function staticLabel(link) {
  switch (link.kind) {
    case "tg_invite":
      return "Запрошення в Telegram-групу або канал";
    case "tg_public":
      return `Telegram @${link.username}: група, канал або людина`;
    case "tg_post":
      return link.private ? "Посилання на пост у закритому чаті Telegram" : `Пост у Telegram @${link.username}`;
    case "tg_other":
      return `Telegram: ${link.service}`;
    case "external":
      return `Сторонній сайт ${link.host}`;
    default:
      return "Некоректне посилання";
  }
}

// Вердикт для одного посилання: level "ok" | "warning" | "error" і пояснення.
function judgeLink(link, policy, info) {
  const onlyTelegram = policy === "telegram";
  const verdict = (level, message, label = staticLabel(link)) => ({ ...link, label, level, message });

  if (link.kind === "invalid") return verdict("error", `Некоректне посилання: ${link.problem}`);
  if (link.kind === "external") {
    return onlyTelegram
      ? verdict("error", "Сторонній сайт, а в цьому чаті дозволені лише посилання на Telegram-групи")
      : verdict("ok", "");
  }

  if (info) {
    const label = `${link.kind === "tg_post" ? "Пост: " : ""}${describeResolved(info)}`;
    if (info.type === "missing") {
      return verdict(
        "error",
        link.kind === "tg_invite" ? "Запрошення недійсне або прострочене" : `Чату @${link.username} не існує`,
        staticLabel(link),
      );
    }
    if (info.type === "unknown") {
      return verdict("warning", `Telegram не відповів: ${info.error || "невідома помилка"}`);
    }
    if (onlyTelegram && (info.type === "user" || info.type === "bot")) {
      return verdict("error", `Це ${RESOLVED_LABELS[info.type]}, а не група`, label);
    }
    if (onlyTelegram && info.type === "channel") {
      return verdict("warning", "Це канал, а не група", label);
    }
    if (onlyTelegram && link.kind === "tg_post") {
      return verdict("warning", "Посилання на пост, а не на саму групу", label);
    }
    return verdict("ok", "", label);
  }

  if (!onlyTelegram) return verdict("ok", "");
  if (link.kind === "tg_other") return verdict("warning", "Службове посилання Telegram, а не група");
  if (link.kind === "tg_post") return verdict("warning", "Посилання на пост, а не на саму групу");
  if (link.looksLikeBot) return verdict("warning", `@${link.username} схоже на бота, а не на групу`);
  return verdict("ok", "");
}

// Перевірка одного тексту проти примітки чату.
//   resolved: { [resolveKey]: { type, title, membersCount, error } } - відповіді
//   Telegram, якщо посилання вже перевіряли.
// -> { links: [...з level/message/label], errors: [str], warnings: [str], ok }
function validateText(text, policy = "any", resolved = {}) {
  const links = extractLinks(text).map((link) => {
    const key = resolveKey(link);
    return judgeLink(link, policy, key ? resolved[key] : null);
  });
  const errors = links.filter((l) => l.level === "error").map((l) => `${l.raw}: ${l.message}`);
  const warnings = links.filter((l) => l.level === "warning").map((l) => `${l.raw}: ${l.message}`);
  return { links, errors, warnings, ok: errors.length === 0 };
}

module.exports = {
  POLICIES,
  POLICY_LABELS,
  extractLinks,
  classifyLink,
  isTelegram,
  resolveKey,
  validateText,
};
