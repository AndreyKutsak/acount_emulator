const TelegramAccount = require("../models/TelegramAccount");
const TelegramBroadcastTask = require("../models/TelegramBroadcastTask");
const TelegramBroadcastLog = require("../models/TelegramBroadcastLog");
const telegramService = require("../services/telegramService");
const broadcast = require("../services/telegramBroadcast");
const messageLinks = require("../services/messageLinks");
const spintax = require("../services/spintax");
const { isValidTimeZone, parseHHMM } = require("../services/zonedTime");

const MAX_MESSAGES = 20;
// Telegram приймає до 4096 символів в одному повідомленні.
const MAX_LENGTH = 4096;

function badRequest(message, extra = {}) {
  const err = new Error(message);
  err.status = 400;
  Object.assign(err, extra);
  return err;
}

function sendError(res, err) {
  const body = { message: err.message };
  if (err.linkCheck) body.linkCheck = err.linkCheck;
  if (err.status) return res.status(err.status).json(body);
  // Відповідь Telegram, а не помилка в нашому коді.
  if (err.errorMessage || err.seconds) {
    return res.status(err.seconds ? 429 : 502).json({ message: broadcast.errorText(err) });
  }
  return null;
}

function handle(fn) {
  return async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (!sendError(res, err)) next(err);
    }
  };
}

// Як handle, але спершу завантажує авторизований акаунт із :id.
function withAccount(fn) {
  return handle(async (req, res) => {
    const account = await TelegramAccount.findById(req.params.id);
    if (!account) return res.status(404).json({ message: "Акаунт не знайдено" });
    if (account.authStatus !== "authorized") {
      return res.status(409).json({ message: "Акаунт не авторизований у Telegram" });
    }
    await fn(account, req, res);
  });
}

function intInRange(value, label, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw badRequest(`${label}: ціле число від ${min} до ${max}`);
  }
  return n;
}

function normalizePolicy(value) {
  if (!messageLinks.POLICIES.includes(value)) {
    throw badRequest("Примітка про посилання: «telegram» (лише Telegram-групи) або «any» (будь-який сайт)");
  }
  return value;
}

// ---------- перевірка посилань ----------

// Кожен варіант тексту проти примітки. resolved - відповіді Telegram, якщо є.
function checkMessages(messages, policy, resolved = {}) {
  return messages.map((text, index) => ({ index, ...messageLinks.validateText(text, policy, resolved) }));
}

function allLinks(messages) {
  return messages.flatMap((text) => messageLinks.extractLinks(text));
}

function linkErrors(results) {
  return results.flatMap((r) =>
    r.errors.map((e) => (results.length > 1 ? `Варіант ${r.index + 1}: ${e}` : e)),
  );
}

// Перевірка, що блокує збереження: формат і примітка, а для Telegram-посилань ще
// й відповідь Telegram (неіснуюча група, прострочене запрошення, людина замість
// групи). Якщо Telegram недоступний, зберігається за статичною перевіркою.
async function assertLinksAllowed(account, messages, policy) {
  let results = checkMessages(messages, policy);
  let errors = linkErrors(results);
  if (!errors.length) {
    const links = allLinks(messages).filter(messageLinks.isTelegram);
    if (links.length) {
      try {
        const resolved = await telegramService.inspectLinks(account, links, messageLinks.resolveKey);
        results = checkMessages(messages, policy, resolved);
        errors = linkErrors(results);
      } catch (err) {
        console.warn(`[tg-broadcast] link check skipped: ${err.errorMessage || err.message}`);
      }
    }
  }
  if (errors.length) {
    throw badRequest(`Посилання не пройшли перевірку: ${errors.join("; ")}`, { linkCheck: results });
  }
}

function cleanMessagesInput(value) {
  const messages = broadcast.cleanMessages(Array.isArray(value) ? value : [value]);
  if (!messages.length) throw badRequest("Додайте текст повідомлення");
  if (messages.length > MAX_MESSAGES) throw badRequest(`Щонайбільше ${MAX_MESSAGES} варіантів тексту`);
  messages.forEach((text, i) => {
    // Spintax розгортається по-різному, тому перевіряється кілька варіантів.
    const longest = Math.max(...spintax.samples(text, 8).map((s) => s.length), 0);
    if (longest > MAX_LENGTH) {
      throw badRequest(`Варіант ${i + 1}: ${longest} символів, а Telegram приймає до ${MAX_LENGTH}`);
    }
  });
  return messages;
}

// ---------- налаштування завдання ----------

function scheduleSnapshot(task) {
  return JSON.stringify(task.toObject().schedule);
}

// Накладає body на поточні налаштування і перевіряє результат цілком.
// -> чи змінився розклад (або завдання щойно ввімкнули).
function applySettings(task, body = {}) {
  const before = scheduleSnapshot(task);
  const current = task.toObject();

  if (body.messages !== undefined) task.messages = cleanMessagesInput(body.messages);
  if (body.linkPolicy !== undefined) task.linkPolicy = normalizePolicy(body.linkPolicy);

  const s = { ...current.schedule, ...(body.schedule || {}) };
  if (!isValidTimeZone(s.timezone)) throw badRequest(`Невідомий часовий пояс «${s.timezone}»`);
  const days = [...new Set((s.days || []).map(Number))].sort();
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    throw badRequest("Оберіть хоча б один день тижня");
  }
  const from = parseHHMM(s.activeFrom);
  const to = parseHHMM(s.activeTo);
  if (from === null || to === null) throw badRequest("Час роботи у форматі 09:00");
  if (from >= to) throw badRequest("Початок робочого часу має бути раніше за кінець");
  const intervalMinutes = intInRange(s.intervalMinutes, "Інтервал, хв", 5, 10080);
  const maxJitter = Math.min(720, Math.floor(intervalMinutes / 2));
  task.schedule = {
    timezone: s.timezone,
    days,
    activeFrom: s.activeFrom,
    activeTo: s.activeTo,
    intervalMinutes,
    // Зсув більший за половину інтервалу (типові 15 хв при інтервалі 20 хв)
    // не відхиляється, а зменшується до допустимого.
    jitterMinutes: Math.min(intInRange(s.jitterMinutes, "Випадковий зсув, хв", 0, 720), maxJitter),
    maxPerDay: intInRange(s.maxPerDay, "Повідомлень на добу", 1, 300),
  };

  let enabledNow = false;
  if (body.enabled !== undefined) {
    const enabled = Boolean(body.enabled);
    enabledNow = enabled && !task.enabled;
    task.enabled = enabled;
  }
  return before !== scheduleSnapshot(task) || enabledNow;
}

async function describeTask(task) {
  const obj = task.toObject();
  obj.account = String(task.account?._id ?? task.account);
  return {
    ...obj,
    linkPolicyLabel: messageLinks.POLICY_LABELS[task.linkPolicy],
    sentToday: await broadcast.sentToday(task),
  };
}

// ---------- ендпоінти ----------

exports.status = (req, res) => res.json(broadcast.getStatus());

// Без звернення до Telegram: які посилання є в тексті і чи підходять під примітку
// (з урахуванням того, що Telegram уже відповідав про ці посилання раніше).
// Body: { messages: [..] | text, linkPolicy }
exports.validate = handle(async (req, res) => {
  const policy = normalizePolicy(req.body?.linkPolicy || "any");
  const messages = Array.isArray(req.body?.messages) ? req.body.messages.map(String) : [String(req.body?.text || "")];
  const resolved = telegramService.cachedLinkInfo(allLinks(messages), messageLinks.resolveKey);
  res.json({ policy, policyLabel: messageLinks.POLICY_LABELS[policy], results: checkMessages(messages, policy, resolved) });
});

// Те саме, але Telegram-посилання перевіряються через акаунт: група це, канал,
// людина, бот чи їх не існує.
exports.checkLinks = withAccount(async (account, req, res) => {
  const policy = normalizePolicy(req.body?.linkPolicy || "any");
  const messages = Array.isArray(req.body?.messages) ? req.body.messages.map(String) : [String(req.body?.text || "")];
  const links = allLinks(messages).filter(messageLinks.isTelegram);
  const resolved = links.length
    ? await telegramService.inspectLinks(account, links, messageLinks.resolveKey)
    : {};
  res.json({
    policy,
    policyLabel: messageLinks.POLICY_LABELS[policy],
    checkedInTelegram: Object.keys(resolved).length,
    results: checkMessages(messages, policy, resolved),
  });
});

exports.listTasks = handle(async (req, res) => {
  const tasks = await TelegramBroadcastTask.find({ account: req.params.id }).sort({ createdAt: -1 });
  res.json(await Promise.all(tasks.map(describeTask)));
});

const MAX_CHATS_PER_REQUEST = 50;

function chatIdsInput(body = {}) {
  const raw = Array.isArray(body.chatIds) ? body.chatIds : [body.chatId];
  const ids = [...new Set(raw.map((id) => String(id || "").trim()).filter(Boolean))];
  if (!ids.length) throw badRequest("Оберіть хоча б один чат");
  if (ids.length > MAX_CHATS_PER_REQUEST) {
    throw badRequest(`За раз можна обрати до ${MAX_CHATS_PER_REQUEST} чатів`);
  }
  return ids;
}

// Чати за id: спершу зі списку чатів акаунта (один запит на всі), а яких там
// немає - поштучно. -> Map(id -> chat | { error })
async function loadChats(account, ids) {
  const found = new Map();
  if (ids.length > 1) {
    for (const chat of await telegramService.listChats(account)) {
      if (ids.includes(chat.id)) found.set(chat.id, chat);
    }
  }
  for (const id of ids) {
    if (found.has(id)) continue;
    try {
      found.set(id, await telegramService.getChat(account, id));
    } catch (err) {
      // Один недоступний чат не зриває створення решти.
      if (ids.length === 1) throw err;
      found.set(id, { id, error: broadcast.errorText(err) });
    }
  }
  return found;
}

// Body: { chatIds: [...] } (або один chatId) + налаштування. Кожен чат отримує
// свою розсилку з однаковими текстом, приміткою й розкладом.
// -> 201 { created: [...], skipped: [{ chatId, chatTitle, reason }] }
exports.createTask = withAccount(async (account, req, res) => {
  const ids = chatIdsInput(req.body);

  // Налаштування й посилання перевіряються один раз, на зразку.
  const sample = new TelegramBroadcastTask({
    account: account._id,
    chatId: "-",
    chatType: "supergroup",
    linkPolicy: normalizePolicy(req.body?.linkPolicy || "telegram"),
    messages: cleanMessagesInput(req.body?.messages),
  });
  applySettings(sample, { ...req.body, enabled: undefined });
  const enabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : true;
  await assertLinksAllowed(account, sample.messages, sample.linkPolicy);

  const chats = await loadChats(account, ids);
  const existing = new Set(
    await TelegramBroadcastTask.distinct("chatId", { account: account._id, chatId: { $in: ids } }),
  );
  const created = [];
  const skipped = [];
  const skip = (chat, reason) => skipped.push({ chatId: chat.id, chatTitle: chat.title || "", reason });

  for (const id of ids) {
    const chat = chats.get(id);
    if (chat.error) {
      skip(chat, chat.error);
      continue;
    }
    if (!chat.canWrite) {
      skip(chat, `акаунт не може писати: ${chat.writeBlock}`);
      continue;
    }
    if (existing.has(chat.id)) {
      skip(chat, "розсилка в цей чат уже є, змініть наявну");
      continue;
    }
    const task = new TelegramBroadcastTask({
      account: account._id,
      chatId: chat.id,
      chatTitle: chat.title,
      chatUsername: chat.username || "",
      chatType: chat.type,
      linkPolicy: sample.linkPolicy,
      messages: sample.messages,
      schedule: sample.toObject().schedule,
      enabled,
    });
    task.nextRunAt = enabled ? broadcast.firstRun(task.schedule, new Date()) : null;
    try {
      await task.save();
      created.push(await describeTask(task));
    } catch (err) {
      if (err.code !== 11000) throw err;
      skip(chat, "розсилка в цей чат уже є, змініть наявну");
    }
  }

  if (!created.length) {
    const reasons = skipped.map((s) => `«${s.chatTitle || s.chatId}»: ${s.reason}`).join("; ");
    return res.status(ids.length === 1 ? 400 : 409).json({ message: `Жодної розсилки не створено. ${reasons}`, skipped });
  }
  res.status(201).json({ created, skipped });
});

exports.updateTask = handle(async (req, res) => {
  const task = await broadcast.updateTask(req.params.taskId, async (doc) => {
    const changed = applySettings(doc, req.body || {});
    if (req.body?.messages !== undefined || req.body?.linkPolicy !== undefined) {
      await assertLinksAllowed(doc.account, doc.messages, doc.linkPolicy);
    }
    return changed;
  });
  res.json(await describeTask(task));
});

exports.deleteTask = handle(async (req, res) => {
  if (broadcast.isBusy(req.params.taskId)) {
    return res.status(409).json({ message: "Розсилка зараз надсилається, спробуйте за кілька секунд" });
  }
  const task = await TelegramBroadcastTask.findByIdAndDelete(req.params.taskId);
  if (!task) return res.status(404).json({ message: "Розсилку не знайдено" });
  res.json({ message: "Розсилку видалено" });
});

exports.runTask = handle(async (req, res) => {
  const { result, task } = await broadcast.runNow(req.params.taskId);
  res.json({ status: result.status, reason: result.reason || "", log: result.log, task: await describeTask(task) });
});

exports.taskLogs = handle(async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 30, 1), 200);
  res.json(await TelegramBroadcastLog.find({ task: req.params.taskId }).sort({ createdAt: -1 }).limit(limit));
});
