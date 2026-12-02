// Автореєстрація акаунтів Threads на Android-пристрої через AI-агента моста (ui_agent.py).
//
// Потік одного запису (models/Registration.js):
//   1) claim: запис із статусом new/failed атомарно стає in_progress (так двічі не візьмуться);
//   2) фаза 1: агент отримує data {email, password, first_name, last_name, username?} і сам підставляє
//      значення у поля форми за їхніми підказками (автозаповнення ui_agent), доходить до екрана «введіть
//      код з листа» і завершується. Відтоді пошта вважається використаною (codeRequestedAt);
//   3) код: бекенд опитує скриньку по IMAP (mailCode.js) і/або чекає код, введений вручну
//      (POST /api/registrations/:id/code) - що настане раніше;
//   4) фаза 2: агент отримує data {code}, вводить його й проходить решту екранів;
//   5) успіх -> статус registered + створений SocialAccount (authorized); невдача після запиту коду -> used,
//      до запиту коду -> failed (пошту можна пробувати знову).
//
// Паролі шифруються (cryptoService), у відповідях API їх немає; агенту дані йдуть через змінні середовища
// його процесу (agent_runner), а помилки перед збереженням очищаються від пароля й коду.

const AGENT_PACKAGE = process.env.ANDROID_THREADS_PACKAGE || "com.instagram.barcelona";
const MAX_ATTEMPTS = Number(process.env.REG_MAX_ATTEMPTS || 3);
const FORM_STEPS = Number(process.env.REG_FORM_STEPS || 40);
const CODE_STEPS = Number(process.env.REG_CODE_STEPS || 25);
const AGENT_TIMEOUT_MS = Number(process.env.REG_AGENT_TIMEOUT_MS || 20 * 60 * 1000);
const CODE_TIMEOUT_MS = Number(process.env.REG_CODE_TIMEOUT_MS || 10 * 60 * 1000);
const POLL_MS = Number(process.env.REG_POLL_MS || 3000);
const MAIL_POLL_MS = Number(process.env.REG_MAIL_POLL_MS || 8000);
const MAIL_MARGIN_MS = 30 * 1000;   // лист міг прийти трохи раніше, ніж ми зафіксували запит коду

const SUMMARY_RE = /Підсумок: статус=(\S+) кроків=(\d+) повідомлення=(.*)$/;

const httpError = (status, message) => Object.assign(new Error(message), { status });

function formGoal(rec) {
  return (
    "In the Threads app create a NEW account using the EMAIL address (not a phone number). " +
    'If a login screen is shown, first open "Create new account" / "Sign up" (Threads may go through the Instagram sign-up screens - that is fine). ' +
    "Fill every field the screens ask for with the known data; never invent values. After a screen is filled, tap Next / Continue / Sign up. " +
    (rec.birthDate ? `If a date of birth is asked, use ${rec.birthDate}. ` : "") +
    "Use done as soon as the app asks for the confirmation code that was emailed to the address. Do NOT enter any code yourself. " +
    "If the email is rejected, already registered, or sign-up is blocked, use fail and say why."
  );
}

function codeGoal() {
  return (
    "The app is waiting for the confirmation code that was emailed. Type the known code into the code field, " +
    "tap Next / Confirm, then go through the remaining sign-up screens (skip optional steps: contacts, photo, follow suggestions, notifications). " +
    "Use done only when the Threads home feed (or the main app screen) is visible. " +
    "If the app says the code is wrong or expired, or sign-up is blocked, use fail and say why."
  );
}

// Прибрати з тексту секрети (пароль, код), перш ніж писати його в базу чи віддавати клієнту.
function redact(text, secrets) {
  let out = String(text || "");
  for (const s of secrets) if (s && String(s).length >= 4) out = out.split(String(s)).join("***");
  return out.slice(0, 500);
}

function parseSummary(log = []) {
  for (let i = log.length - 1; i >= 0; i--) {
    const m = SUMMARY_RE.exec(log[i]);
    if (m) return { status: m[1], steps: Number(m[2]), message: m[3].trim() };
  }
  return null;
}

function mongoRepo(Registration) {
  const { AVAILABLE } = Registration;
  const eligible = { status: { $in: AVAILABLE }, attempts: { $lt: MAX_ATTEMPTS } };
  const claim = (filter, serial) =>
    Registration.findOneAndUpdate(
      filter,
      {
        $set: { status: "in_progress", stage: "Запуск", lastError: "", startedAt: new Date(), finishedAt: null, codeRequestedAt: null, serial: serial || "" },
        $inc: { attempts: 1 },
      },
      { new: true, sort: { createdAt: 1 } },
    );
  return {
    get: (id) => Registration.findById(id),
    claimById: (id, serial) => claim({ _id: id, ...eligible }, serial),
    claimNext: (serial) => claim(eligible, serial),
    patch: (id, fields) => Registration.findByIdAndUpdate(id, { $set: fields }, { new: true }),
    // Після перезапуску сервера потік пропав: незавершене не лишаємо «в роботі».
    recoverStale: async () => {
      const used = await Registration.updateMany(
        { status: { $in: ["in_progress", "awaiting_code"] }, codeRequestedAt: { $ne: null } },
        { $set: { status: "used", stage: "", lastError: "Сервер перезапущено посеред реєстрації", finishedAt: new Date() } },
      );
      const failed = await Registration.updateMany(
        { status: { $in: ["in_progress", "awaiting_code"] } },
        { $set: { status: "failed", stage: "", lastError: "Сервер перезапущено посеред реєстрації", finishedAt: new Date() } },
      );
      return used.modifiedCount + failed.modifiedCount;
    },
  };
}

function createService(deps = {}) {
  const repo = deps.repo;
  const bridge = deps.bridge;
  const mail = deps.mail;
  const crypto = deps.crypto;
  const createAccount = deps.createAccount;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || (() => Date.now());
  const cfg = { pollMs: POLL_MS, mailPollMs: MAIL_POLL_MS, agentTimeoutMs: AGENT_TIMEOUT_MS, codeTimeoutMs: CODE_TIMEOUT_MS, ...deps.config };

  const active = new Map();      // id -> { cancelled, manualCode, serial }
  const busyDevices = new Set(); // пристрій займає одна реєстрація (міст теж відхилить 409, але ловимо раніше)
  const deviceKey = (serial) => serial || "default";

  const setStage = (id, stage, extra = {}) => repo.patch(id, { stage, ...extra }).catch(() => {});

  // Запустити агента й дочекатися завершення. -> { ok, status, steps, message }
  async function runAgent(ctx, { goal, data, steps, model }) {
    const started = await bridge.agentRun({ goal, steps, model, data, apps: [AGENT_PACKAGE], serial: ctx.serial });
    const deadline = now() + cfg.agentTimeoutMs;
    for (;;) {
      if (ctx.cancelled) {
        await bridge.agentStop(ctx.serial).catch(() => {});
        throw httpError(499, "Скасовано користувачем");
      }
      if (now() > deadline) {
        await bridge.agentStop(ctx.serial).catch(() => {});
        throw httpError(504, "Агент не завершив роботу за відведений час");
      }
      await sleep(cfg.pollMs);
      const st = await bridge.agentStatus(ctx.serial);
      // st.started збігається, лише коли це саме наш запуск, а не попередній, що вже завершився
      if (st.idle || st.started !== started.started || st.running) continue;
      const sum = parseSummary(st.log);
      if (sum) return { ok: sum.status === "FINISHED", ...sum };
      return { ok: false, status: "CRASHED", steps: 0, message: `агент завершився без підсумку (код ${st.returncode})` };
    }
  }

  // Код: IMAP (якщо скринька налаштована) і/або введений вручну - що раніше. null - не дочекались.
  async function obtainCode(rec, ctx, password) {
    const imap = mail.resolveImap(rec.email, rec.mail, password);
    const since = new Date(new Date(rec.codeRequestedAt || now()).getTime() - MAIL_MARGIN_MS - 60 * 1000);
    const deadline = now() + cfg.codeTimeoutMs;
    let lastMailError = "";
    let nextMail = 0;
    while (now() < deadline) {
      if (ctx.cancelled) throw httpError(499, "Скасовано користувачем");
      if (ctx.manualCode) return ctx.manualCode;
      if (imap && now() >= nextMail) {
        nextMail = now() + cfg.mailPollMs;
        try {
          const code = await mail.findCode(imap, { since });
          if (code) return code;
          if (lastMailError) {
            lastMailError = "";
            await setStage(rec._id, "Очікування коду з пошти");
          }
        } catch (err) {
          if (err.message !== lastMailError) {
            lastMailError = err.message;
            await setStage(rec._id, `Очікування коду (${redact(err.message, [password])}); можна ввести вручну`);
          }
        }
      }
      await sleep(Math.min(cfg.pollMs, 1000));
    }
    return null;
  }

  async function run(rec, opts) {
    const id = rec._id;
    const ctx = active.get(String(id));
    const password = crypto.decrypt(rec.passwordEncrypted);
    const mailPassword = rec.mail?.passwordEncrypted ? crypto.decrypt(rec.mail.passwordEncrypted) : "";
    let secrets = [password, mailPassword];
    let codeRequested = false;
    try {
      await setStage(id, "Заповнення форми реєстрації");
      const formData = {
        email: rec.email,
        password,
        first_name: rec.firstName,
        last_name: rec.lastName,
        ...(rec.username ? { username: rec.username } : {}),
      };
      const form = await runAgent(ctx, { goal: formGoal(rec), data: formData, steps: FORM_STEPS, model: opts.model });
      if (!form.ok) throw Object.assign(new Error(`Форма: ${form.message || form.status}`), { phase: "form" });

      codeRequested = true;
      const requestedAt = new Date(now());
      await repo.patch(id, { status: "awaiting_code", stage: mailPassword ? "Очікування коду з пошти" : "Очікування коду: введіть його вручну", codeRequestedAt: requestedAt });
      const code = await obtainCode({ _id: id, email: rec.email, mail: rec.mail, codeRequestedAt: requestedAt }, ctx, mailPassword);
      if (!code) throw Object.assign(new Error("Код із пошти не отримано вчасно"), { phase: "code" });
      secrets = [...secrets, code];

      await repo.patch(id, { status: "in_progress", stage: "Введення коду підтвердження" });
      const fin = await runAgent(ctx, { goal: codeGoal(), data: { code }, steps: CODE_STEPS, model: opts.model });
      if (!fin.ok) throw Object.assign(new Error(`Підтвердження: ${fin.message || fin.status}`), { phase: "confirm" });

      const account = await createAccount({
        platform: "threads",
        username: rec.username || rec.email.split("@")[0],
        displayName: [rec.firstName, rec.lastName].filter(Boolean).join(" "),
        passwordEncrypted: rec.passwordEncrypted,
        authStatus: "authorized",
        authCheckedAt: new Date(now()),
        notes: `Зареєстровано автоматично, пошта ${rec.email}. Ім'я користувача могло бути змінене застосунком - перевірте.`,
      });
      await repo.patch(id, { status: "registered", stage: "", lastError: "", finishedAt: new Date(now()), socialAccount: account._id });
    } catch (err) {
      const status = codeRequested ? "used" : "failed";
      await repo
        .patch(id, { status, stage: "", lastError: redact(err.message, secrets), finishedAt: new Date(now()) })
        .catch(() => {});
    } finally {
      active.delete(String(id));
      busyDevices.delete(deviceKey(opts.serial));
    }
  }

  return {
    // Взяти запис (за id або наступний вільний) і запустити реєстрацію у фоні. -> { record, done }
    async start({ id, serial, model } = {}) {
      if (busyDevices.has(deviceKey(serial))) throw httpError(409, "На цьому пристрої вже йде реєстрація");
      busyDevices.add(deviceKey(serial));
      let rec;
      try {
        rec = id ? await repo.claimById(id, serial) : await repo.claimNext(serial);
        if (!rec) {
          if (id) {
            const exists = await repo.get(id);
            if (!exists) throw httpError(404, "Запис реєстрації не знайдено");
            throw httpError(409, `Запис зі статусом «${exists.status}» не можна запускати: беруться лише нові й невдалі (до ${MAX_ATTEMPTS} спроб)`);
          }
          throw httpError(404, "Немає незареєстрованих записів: додайте пошту або поверніть запис у статус «new»");
        }
      } catch (err) {
        busyDevices.delete(deviceKey(serial));
        throw err;
      }
      active.set(String(rec._id), { cancelled: false, manualCode: "", serial });
      const done = run(rec, { serial, model });
      return { record: rec, done };
    },

    // Код, введений вручну, замість/раніше за IMAP.
    submitCode(id, code) {
      const ctx = active.get(String(id));
      if (!ctx) throw httpError(409, "Реєстрація зараз не виконується (потік не активний)");
      const clean = String(code || "").trim();
      if (!/^[A-Za-z0-9]{4,10}$/.test(clean)) throw httpError(400, "Код має бути 4-10 символів (літери й цифри)");
      ctx.manualCode = clean;
    },

    async cancel(id) {
      const ctx = active.get(String(id));
      if (!ctx) throw httpError(409, "Реєстрація зараз не виконується");
      ctx.cancelled = true;
      await bridge.agentStop(ctx.serial).catch(() => {});
    },

    isActive: (id) => active.has(String(id)),
    recoverStale: () => repo.recoverStale(),
  };
}

let instance = null;
// Службовий екземпляр з реальними залежностями (створюється при першому зверненні).
function getService() {
  if (!instance) {
    const Registration = require("../models/Registration");
    const SocialAccount = require("../models/SocialAccount");
    instance = createService({
      repo: mongoRepo(Registration),
      bridge: require("./androidBridgeService"),
      mail: require("./mailCode"),
      crypto: require("./cryptoService"),
      createAccount: (data) => SocialAccount.create(data),
    });
  }
  return instance;
}

module.exports = { createService, getService, mongoRepo, parseSummary, redact, formGoal, codeGoal, MAX_ATTEMPTS };
