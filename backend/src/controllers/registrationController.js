const Registration = require("../models/Registration");
const { encrypt } = require("../services/cryptoService");
const { getService, MAX_ATTEMPTS } = require("../services/registration");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Ручні зміни статусу (повернути пошту в роботу або позначити вручну); in_progress/awaiting_code ставить лише потік.
const MANUAL_STATUSES = ["new", "failed", "used", "registered"];

// Без паролів; про доступ до скриньки лише чи він налаштований.
function toSafe(rec) {
  const obj = rec.toObject ? rec.toObject() : { ...rec };
  const hasMailPassword = Boolean(obj.mail?.passwordEncrypted);
  delete obj.passwordEncrypted;
  if (obj.mail) delete obj.mail.passwordEncrypted;
  obj.mail = { ...(obj.mail || {}), passwordSet: hasMailPassword };
  obj.running = getService().isActive(obj._id);
  obj.canStart = ["new", "failed"].includes(obj.status) && obj.attempts < MAX_ATTEMPTS;
  return obj;
}

function mailFromBody(mail = {}, existing = {}) {
  const out = {
    host: String(mail.host ?? existing.host ?? "").trim(),
    port: Number(mail.port ?? existing.port ?? 993) || 993,
    secure: mail.secure ?? existing.secure ?? true,
    user: String(mail.user ?? existing.user ?? "").trim(),
    passwordEncrypted: existing.passwordEncrypted || "",
  };
  // Порожнє значення не стирає збережений пароль скриньки; щоб стерти - mail.clearPassword.
  if (mail.clearPassword) out.passwordEncrypted = "";
  else if (mail.password) out.passwordEncrypted = encrypt(String(mail.password));
  return out;
}

// Помилки сервісу несуть err.status (404/409/400); глобальний errorHandler його не читає - віддаємо самі.
function respondError(err, res, next) {
  if (err?.status >= 400 && err.status < 500) return res.status(err.status).json({ message: err.message });
  return next(err);
}

exports.list = async (req, res, next) => {
  try {
    const items = await Registration.find().sort({ createdAt: -1 });
    res.json(items.map(toSafe));
  } catch (err) {
    next(err);
  }
};

exports.create = async (req, res, next) => {
  try {
    const { email, password, firstName, lastName, username, birthDate, mail } = req.body || {};
    if (!email || !EMAIL_RE.test(String(email).trim())) {
      return res.status(400).json({ message: "Вкажіть коректну пошту" });
    }
    if (!password || String(password).length < 6) {
      return res.status(400).json({ message: "Пароль акаунта потрібен (від 6 символів)" });
    }
    if (!String(firstName || "").trim()) {
      return res.status(400).json({ message: "Вкажіть ім'я" });
    }
    const rec = await Registration.create({
      email,
      passwordEncrypted: encrypt(String(password)),
      firstName,
      lastName,
      username,
      birthDate,
      mail: mailFromBody(mail),
    });
    res.status(201).json(toSafe(rec));
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "Ця пошта вже додана" });
    next(err);
  }
};

exports.update = async (req, res, next) => {
  try {
    const rec = await Registration.findById(req.params.id);
    if (!rec) return res.status(404).json({ message: "Запис не знайдено" });
    if (getService().isActive(rec._id) || ["in_progress", "awaiting_code"].includes(rec.status)) {
      return res.status(409).json({ message: "Поки йде реєстрація, запис не можна змінювати" });
    }
    const { email, password, firstName, lastName, username, birthDate, mail } = req.body || {};
    if (email !== undefined) {
      if (!EMAIL_RE.test(String(email).trim())) return res.status(400).json({ message: "Вкажіть коректну пошту" });
      rec.email = email;
    }
    if (password) {
      if (String(password).length < 6) return res.status(400).json({ message: "Пароль акаунта: від 6 символів" });
      rec.passwordEncrypted = encrypt(String(password));
    }
    if (firstName !== undefined) rec.firstName = firstName;
    if (lastName !== undefined) rec.lastName = lastName;
    if (username !== undefined) rec.username = username;
    if (birthDate !== undefined) rec.birthDate = birthDate;
    if (mail) rec.mail = mailFromBody(mail, rec.mail?.toObject ? rec.mail.toObject() : rec.mail);
    await rec.save();
    res.json(toSafe(rec));
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: "Ця пошта вже додана" });
    next(err);
  }
};

exports.remove = async (req, res, next) => {
  try {
    const rec = await Registration.findById(req.params.id);
    if (!rec) return res.status(404).json({ message: "Запис не знайдено" });
    if (getService().isActive(rec._id)) {
      return res.status(409).json({ message: "Спершу скасуйте реєстрацію, що виконується" });
    }
    await rec.deleteOne();
    res.json({ message: "Видалено" });
  } catch (err) {
    next(err);
  }
};

// Запустити реєстрацію: за id або (без id) наступного незареєстрованого запису. Відповідь одразу, далі - у фоні.
exports.start = async (req, res, next) => {
  try {
    const { id, serial, model } = req.body || {};
    const { record } = await getService().start({ id, serial: serial || undefined, model: model || undefined });
    res.status(202).json(toSafe(record));
  } catch (err) {
    respondError(err, res, next);
  }
};

exports.submitCode = async (req, res, next) => {
  try {
    getService().submitCode(req.params.id, req.body?.code);
    res.json({ message: "Код передано агенту" });
  } catch (err) {
    respondError(err, res, next);
  }
};

exports.cancel = async (req, res, next) => {
  try {
    await getService().cancel(req.params.id);
    res.json({ message: "Скасування запущено" });
  } catch (err) {
    respondError(err, res, next);
  }
};

// Ручна зміна статусу: повернути пошту в роботу (new), позначити використаною/зареєстрованою.
exports.setStatus = async (req, res, next) => {
  try {
    const { status } = req.body || {};
    if (!MANUAL_STATUSES.includes(status)) {
      return res.status(400).json({ message: `Статус: ${MANUAL_STATUSES.join(", ")}` });
    }
    const rec = await Registration.findById(req.params.id);
    if (!rec) return res.status(404).json({ message: "Запис не знайдено" });
    if (getService().isActive(rec._id)) {
      return res.status(409).json({ message: "Поки йде реєстрація, статус не змінюється" });
    }
    rec.status = status;
    rec.stage = "";
    if (status === "new") {
      rec.attempts = 0;
      rec.lastError = "";
      rec.codeRequestedAt = null;
    }
    await rec.save();
    res.json(toSafe(rec));
  } catch (err) {
    next(err);
  }
};

exports.toSafe = toSafe;
