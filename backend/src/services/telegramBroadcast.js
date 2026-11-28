// Періодична розсилка повідомлень у групи й канали Telegram.
//
// Кожне TelegramBroadcastTask каже: від цього акаунта, у цей чат, одне з цих
// повідомлень, раз на intervalMinutes (± jitterMinutes), лише в робочі дні й
// години і не більше maxPerDay за добу. Фоновий цикл раз на кілька секунд бере
// завдання, чий nextRunAt настав, надсилає і планує наступне.
//
// Перед кожним надсиланням текст перевіряється проти примітки чату (linkPolicy):
// у чаті «лише Telegram-групи» повідомлення зі стороннім сайтом не піде. Ліміти
// активності акаунта (services/telegramLimits.js) діють і тут.

const TelegramBroadcastTask = require("../models/TelegramBroadcastTask");
const TelegramBroadcastLog = require("../models/TelegramBroadcastLog");
const telegramService = require("./telegramService");
const messageLinks = require("./messageLinks");
const spintax = require("./spintax");
const { zonedParts, zonedTimeToDate, parseHHMM } = require("./zonedTime");

const ENABLED =
  process.env.SCHEDULER_ENABLED !== "false" &&
  process.env.TELEGRAM_BROADCAST_ENABLED !== "false";
const INTERVAL_MS = Number(process.env.TELEGRAM_BROADCAST_INTERVAL_MS) || 30 * 1000;
// Щонайменше стільки між двома повідомленнями розсилки одного акаунта, навіть
// якщо в нього кілька чатів.
const ACCOUNT_GAP_MS = (Number(process.env.TELEGRAM_BROADCAST_ACCOUNT_GAP_SEC) || 90) * 1000;
// Коли ліміти не кажуть, коли можна знову, наступна спроба через стільки.
const RETRY_MS = 15 * 60 * 1000;
const MINUTE = 60 * 1000;

// Після цих помилок завдання не спрацює, доки щось не зміниться в самому Telegram,
// тому воно вимикається, а не падає щоразу.
const FATAL_ERRORS = {
  CHAT_WRITE_FORBIDDEN: "акаунту заборонено писати в цьому чаті",
  CHAT_SEND_PLAIN_FORBIDDEN: "у чаті заборонено текстові повідомлення",
  CHAT_RESTRICTED: "акаунт обмежений у цьому чаті",
  USER_BANNED_IN_CHANNEL: "акаунт обмежений у цьому чаті",
  CHANNEL_PRIVATE: "акаунт не має доступу до чату (вийшов або його видалили)",
  CHAT_ADMIN_REQUIRED: "потрібні права адміністратора",
  CHANNEL_INVALID: "чат не знайдено",
  PEER_ID_INVALID: "чат не знайдено",
  USER_NOT_PARTICIPANT: "акаунт більше не учасник чату",
};

let intervalHandle = null;
let running = false;
let lastRunAt = null;
let lastTickError = null;
const busyTasks = new Set();
// accountId -> час останнього повідомлення розсилки.
const lastAccountSendAt = new Map();

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// ---------- розклад ----------

function nextCalendarDay({ year, month, day }) {
  const d = new Date(Date.UTC(year, month - 1, day + 1));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
  };
}

function startOfLocalDay(now, timezone) {
  return zonedTimeToDate(zonedParts(now, timezone), 0, timezone);
}

function startOfNextLocalDay(now, timezone) {
  return zonedTimeToDate(nextCalendarDay(zonedParts(now, timezone)), 0, timezone);
}

// Найближча мить, не раніше `at`, що потрапляє в робочі дні й години. Якщо
// довелося переносити на початок робочого вікна, додається випадковий зсув у
// межах jitter, щоб день не починався щоразу рівно о 09:00.
function fitWindow(schedule, at, rand = Math.random) {
  const { timezone, days, activeFrom, activeTo, jitterMinutes = 0 } = schedule;
  const from = parseHHMM(activeFrom);
  const to = parseHHMM(activeTo);
  const spread = () => Math.round(rand() * Math.min(jitterMinutes, Math.max(0, to - from - 1)) * MINUTE);
  let cursor = at;
  let day = zonedParts(at, timezone);
  for (let i = 0; i < 9; i += 1) {
    if (days.includes(day.weekday)) {
      const start = zonedTimeToDate(day, from, timezone);
      const end = zonedTimeToDate(day, to, timezone);
      if (cursor < start) return new Date(start.getTime() + spread());
      if (cursor < end) return cursor;
    }
    day = nextCalendarDay(day);
    cursor = zonedTimeToDate(day, 0, timezone);
  }
  return null;
}

// Коли надсилати після надсилання (чи спроби) в `after`. sentToday - скільки
// вже пішло за цю місцеву добу.
function computeNextRun(schedule, after, sentToday, rand = Math.random) {
  const jitter = (rand() * 2 - 1) * schedule.jitterMinutes * MINUTE;
  let at = Math.max(after.getTime() + schedule.intervalMinutes * MINUTE + jitter, after.getTime() + MINUTE);
  if (sentToday >= schedule.maxPerDay) {
    at = Math.max(at, startOfNextLocalDay(after, schedule.timezone).getTime());
  }
  return fitWindow(schedule, new Date(Math.round(at / 1000) * 1000), rand);
}

// Перше надсилання після створення чи ввімкнення: за хвилину-дві, якщо зараз
// робочий час, інакше на початку наступного робочого вікна.
function firstRun(schedule, now, rand = Math.random) {
  const delay = MINUTE + rand() * Math.min(schedule.jitterMinutes, 5) * MINUTE;
  return fitWindow(schedule, new Date(now.getTime() + delay), rand);
}

async function sentToday(task, now = new Date()) {
  return TelegramBroadcastLog.countDocuments({
    task: task._id,
    status: "sent",
    trigger: "schedule",
    createdAt: { $gte: startOfLocalDay(now, task.schedule.timezone) },
  });
}

// ---------- текст ----------

function cleanMessages(messages) {
  return (messages || []).map((m) => String(m || "").trim()).filter(Boolean);
}

// Інший варіант, ніж минулого разу (якщо їх більше одного).
function pickMessage(task, rand = Math.random) {
  const messages = cleanMessages(task.messages);
  if (!messages.length) return null;
  let index = 0;
  if (messages.length > 1) {
    const others = messages.map((_, i) => i).filter((i) => i !== task.lastMessageIndex);
    index = others[Math.floor(rand() * others.length)];
  }
  return { index, text: spintax.render(messages[index]) };
}

// Статична перевірка тексту + збережені відповіді Telegram про посилання.
function checkText(text, policy) {
  const links = messageLinks.extractLinks(text);
  const resolved = telegramService.cachedLinkInfo(links, messageLinks.resolveKey);
  return messageLinks.validateText(text, policy, resolved);
}

// ---------- надсилання ----------

function errorText(err) {
  const code = err.errorMessage;
  if (code && String(code).startsWith("SLOWMODE_WAIT")) {
    return `У чаті повільний режим, наступне повідомлення через ${err.seconds} с`;
  }
  if (err.seconds) return `Telegram просить зачекати ${err.seconds} с (${code || "FLOOD_WAIT"})`;
  if (code && FATAL_ERRORS[code]) return `${FATAL_ERRORS[code]} (${code})`;
  return code || err.message || "Невідома помилка";
}

function setTaskError(task, message) {
  task.lastError = message;
  task.lastErrorAt = new Date();
}

// Одна спроба: вибрати текст, перевірити посилання, надіслати, записати в журнал.
// Помилок Telegram не кидає: вони потрапляють у журнал і task.lastError.
// Завдання зберігає викликач. -> { status, reason, log, retryAt, waitSeconds }
async function sendOnce(task, account, { trigger, now = new Date() }) {
  const base = { task: task._id, account: account._id, chatId: task.chatId, chatTitle: task.chatTitle, trigger };

  const picked = pickMessage(task);
  if (!picked) {
    const reason = "У розсилці немає жодного тексту";
    setTaskError(task, reason);
    return { status: "failed", reason, log: await TelegramBroadcastLog.create({ ...base, status: "failed", reason }) };
  }
  const { index, text } = picked;
  const check = checkText(text, task.linkPolicy);
  const links = check.links.map((l) => ({ raw: l.raw, kind: l.kind, label: l.label }));

  if (!check.ok) {
    const reason = `Не надіслано, посилання не відповідає примітці «${messageLinks.POLICY_LABELS[task.linkPolicy]}»: ${check.errors.join("; ")}`;
    task.stats.failed += 1;
    setTaskError(task, reason);
    const log = await TelegramBroadcastLog.create({ ...base, text, links, status: "failed", reason });
    return { status: "failed", reason, log };
  }

  try {
    const sent = await telegramService.sendChatMessage(account, task.chatId, text, {
      source: trigger === "manual" ? "manual" : "auto",
    });
    const log = await TelegramBroadcastLog.create({
      ...base,
      text,
      links,
      messageId: sent.id,
      messageUrl: sent.url,
      status: "sent",
    });
    task.lastSentAt = now;
    task.lastMessageIndex = index;
    task.stats.sent += 1;
    task.lastError = "";
    lastAccountSendAt.set(String(account._id), Date.now());
    return { status: "sent", log };
  } catch (err) {
    // Ліміти активності: не помилка, просто не зараз. У журнал - лише коли
    // причина змінилась, щоб пауза не засмічувала його записами щоп'ятнадцять хвилин.
    if (err.isLimit) {
      const reason = `Пауза: ${err.message}`;
      const log =
        task.lastError === reason
          ? null
          : await TelegramBroadcastLog.create({ ...base, text, links, status: "skipped", reason });
      setTaskError(task, reason);
      return { status: "skipped", reason, log, retryAt: err.retryAt };
    }
    let reason = errorText(err);
    if (FATAL_ERRORS[err.errorMessage]) {
      task.enabled = false;
      reason += ". Розсилку вимкнено";
    }
    task.stats.failed += 1;
    setTaskError(task, reason);
    const log = await TelegramBroadcastLog.create({ ...base, text, links, status: "failed", reason });
    return { status: "failed", reason, log, waitSeconds: err.seconds || 0 };
  }
}

// ---------- обробка завдання фоновим циклом ----------

async function lastAccountSend(account) {
  const key = String(account._id);
  if (!lastAccountSendAt.has(key)) {
    const last = await TelegramBroadcastLog.findOne({ account: account._id, status: "sent" })
      .sort({ createdAt: -1 })
      .select("createdAt");
    lastAccountSendAt.set(key, last ? last.createdAt.getTime() : 0);
  }
  return lastAccountSendAt.get(key);
}

async function processTask(task, now) {
  const s = task.schedule;
  if (!task.nextRunAt) {
    task.nextRunAt = firstRun(s, now);
    return task.save();
  }
  const account = task.account;
  if (!account || account.authStatus !== "authorized") {
    setTaskError(task, "Акаунт не авторизований у Telegram");
    task.nextRunAt = fitWindow(s, new Date(now.getTime() + RETRY_MS));
    return task.save();
  }

  // Розклад могли змінити або сервер був вимкнений: спершу переконатись, що
  // зараз робочий час і денний ліміт не вичерпано.
  const today = await sentToday(task, now);
  if (today >= s.maxPerDay) {
    task.nextRunAt = computeNextRun(s, now, today);
    return task.save();
  }
  const fitted = fitWindow(s, now);
  if (fitted && fitted > now) {
    task.nextRunAt = fitted;
    return task.save();
  }
  const gapEnd = (await lastAccountSend(account)) + ACCOUNT_GAP_MS;
  if (gapEnd > now.getTime()) {
    // Невеликий випадковий запас, щоб чати не йшли рівно через паузу, але не
    // більше третини паузи: інакше коло по багатьох чатах розтягується.
    const spread = Math.min(30 * 1000, ACCOUNT_GAP_MS / 3);
    task.nextRunAt = new Date(gapEnd + Math.round(Math.random() * spread));
    return task.save();
  }

  const result = await sendOnce(task, account, { trigger: "schedule", now });
  let next = computeNextRun(s, now, today + (result.status === "sent" ? 1 : 0));
  if (result.status === "skipped") {
    const retry = result.retryAt ? new Date(result.retryAt).getTime() + MINUTE : now.getTime() + RETRY_MS;
    next = fitWindow(s, new Date(Math.max(retry, now.getTime() + MINUTE)));
  } else if (result.waitSeconds) {
    const wait = new Date(now.getTime() + (result.waitSeconds + 5) * 1000);
    if (!next || next < wait) next = fitWindow(s, wait);
  }
  task.nextRunAt = task.enabled ? next : null;
  return task.save();
}

async function tick() {
  if (running) return;
  running = true;
  try {
    const now = new Date();
    const tasks = await TelegramBroadcastTask.find({
      enabled: true,
      $or: [{ nextRunAt: null }, { nextRunAt: { $lte: now } }],
    }).populate("account");
    for (const task of tasks) {
      const key = String(task._id);
      if (busyTasks.has(key)) continue;
      busyTasks.add(key);
      try {
        await processTask(task, new Date());
      } catch (err) {
        console.error(`[tg-broadcast] task ${key} failed:`, err.message);
      } finally {
        busyTasks.delete(key);
      }
    }
    lastRunAt = new Date();
    lastTickError = null;
  } catch (err) {
    lastTickError = err.message;
    throw err;
  } finally {
    running = false;
  }
}

// ---------- ручні дії (для контролера) ----------

async function withTask(taskId, fn) {
  const key = String(taskId);
  if (busyTasks.has(key)) throw httpError(409, "Розсилка зараз надсилається, спробуйте за кілька секунд");
  busyTasks.add(key);
  try {
    const task = await TelegramBroadcastTask.findById(taskId).populate("account");
    if (!task) throw httpError(404, "Розсилку не знайдено");
    return await fn(task);
  } finally {
    busyTasks.delete(key);
  }
}

// Одне повідомлення просто зараз, поза розкладом (у денний ліміт розсилки не
// рахується, а в ліміти активності акаунта - так).
async function runNow(taskId) {
  return withTask(taskId, async (task) => {
    if (!task.account || task.account.authStatus !== "authorized") {
      throw httpError(409, "Акаунт не авторизований у Telegram");
    }
    const result = await sendOnce(task, task.account, { trigger: "manual", now: new Date() });
    if (!task.enabled) task.nextRunAt = null;
    await task.save();
    return { result, task };
  });
}

// Зміна налаштувань під замком завдання. apply(task) -> чи змінився розклад
// (тоді наступне надсилання перераховується).
async function updateTask(taskId, apply) {
  return withTask(taskId, async (task) => {
    const scheduleChanged = await apply(task);
    if (!task.enabled) task.nextRunAt = null;
    else if (scheduleChanged || !task.nextRunAt) task.nextRunAt = firstRun(task.schedule, new Date());
    await task.save();
    return task;
  });
}

function isBusy(taskId) {
  return busyTasks.has(String(taskId));
}

// ---------- цикл ----------

function start(intervalMs = INTERVAL_MS) {
  if (!ENABLED) {
    console.log("[tg-broadcast] disabled");
    return null;
  }
  if (intervalHandle) return intervalHandle;
  const run = () => tick().catch((err) => console.error("[tg-broadcast] tick failed:", err.message));
  setTimeout(run, 7000);
  intervalHandle = setInterval(run, intervalMs);
  console.log(`[tg-broadcast] running every ${intervalMs}ms`);
  return intervalHandle;
}

function stop() {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

function getStatus() {
  return {
    enabled: ENABLED,
    running,
    intervalMs: INTERVAL_MS,
    accountGapSec: ACCOUNT_GAP_MS / 1000,
    lastRunAt,
    lastError: lastTickError,
  };
}

module.exports = {
  start,
  stop,
  tick,
  runNow,
  updateTask,
  isBusy,
  sentToday,
  firstRun,
  getStatus,
  cleanMessages,
  errorText,
  // для тестів
  _fitWindow: fitWindow,
  _computeNextRun: computeNextRun,
  _pickMessage: pickMessage,
};
