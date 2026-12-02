// Віддалена конфігурація застосунку.
//
// Параметри роботи (увімкнені можливості, вікно дії) застосунок бере не з
// локального файла, а з підписаного джерела: RUNTIME_CONFIG_URL. Підпис
// перевіряється вшитим відкритим ключем - конфігурацію, змінену в дорозі чи на
// диску, застосунок відхиляє. До отримання дійсної конфігурації працює режим
// очікування: доступний лише екран активації.
//
// Локальний режим: RUNTIME_CONFIG_KEY у .env - підпис саме цього встановлення,
// тоді конфігурація береться локально, без звертань до джерела. Ключ з іншого
// встановлення не підходить.
//
// Оновлення - кожні REFRESH_MS. Без мережі застосунок працює за останньою
// дійсною конфігурацією, але не довше GRACE_MS і не пізніше кінця вікна. «Доба»
// рахується за київським часом; зсув годинника назад ловиться через seenAt.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const TZ = "Europe/Kyiv";
const HOUR = 60 * 60 * 1000;
const REFRESH_MS = 3 * HOUR;
const GRACE_MS = 24 * HOUR;
const WARN_DAYS = 3;
const CLOCK_SKEW_MS = 10 * 60 * 1000;
const TICK_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 25 * 1000;

const SIGN_PUBKEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAq5uuJIEIute3hUxBzbGo
dY7Tl31QcC30UkQO2WqxLFo9JsTCtuEhSVwHuOb7xHhsqJzAClgAct5IfLekWph1
IRP4puQF5vbGUsuDSOpebs/F46V8Cqi1J8GgfuA3eyQKQlxB1cznV/Ly2eTD5tG5
uapPJ2hFF0IPgZsBcQQsWSgfVtU4ytay2VTz+Io+4T6rD701c5fQ3/WXb+gMGwkM
O41zx9sCweEIIeCm2HgfJdMErcwI8Lim77r9bV0vVDDTpSdASk+WiPjZ6UHZheW+
HCwAiHmgvDTZ/0VzNO9uOSrV7HJWGrwslEAg1aVv/a/yqJvp+HXm9M/mac4KsM7S
VQIDAQAB
-----END PUBLIC KEY-----
`;

const DEFAULT_STATE_PATH = path.join(__dirname, "../../storage/runtime-config.json");
const LOCAL_PREFIX = "rc1|local|";

// --- Чисті функції -----------------------------------------------------------

function kyivDate(ms) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
}

function humanDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
  return m ? `${m[3]}.${m[2]}.${m[1]}` : String(iso || "");
}

function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / (24 * HOUR));
}

// Стабільний ідентифікатор встановлення - хеш від ідентифікатора машини, тож у
// джерело потрапляє лише похідне значення, а не сам ідентифікатор.
function readMachineId() {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { encoding: "utf8", windowsHide: true, timeout: 5000 },
      );
      const m = /MachineGuid\s+REG_SZ\s+([\w-]+)/i.exec(out);
      if (m) return m[1];
    } else if (process.platform === "darwin") {
      const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 5000,
      });
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
      if (m) return m[1];
    } else {
      for (const f of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        if (fs.existsSync(f)) return fs.readFileSync(f, "utf8").trim();
      }
    }
  } catch {
    // нижче - запасний варіант
  }
  return `host:${os.hostname()}`;
}

function installIdFrom(machineId) {
  return crypto.createHash("sha256").update(`rc1|install|${machineId}`).digest("hex").slice(0, 32);
}

function verifySignature(data, sigB64, publicKey) {
  if (!publicKey || typeof data !== "string" || typeof sigB64 !== "string") return false;
  try {
    return crypto.verify("RSA-SHA256", Buffer.from(data, "utf8"), publicKey, Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}

function sign(data, privateKey) {
  return crypto.sign("RSA-SHA256", Buffer.from(data, "utf8"), privateKey).toString("base64");
}

function localKeyFor(installId, privateKey) {
  return sign(LOCAL_PREFIX + installId, privateKey);
}

function localKeyValid(localKey, installId, publicKey) {
  return Boolean(localKey) && verifySignature(LOCAL_PREFIX + installId, String(localKey).trim(), publicKey);
}

const MESSAGES = {
  setup_required: () => "Введіть ключ, щоб активувати застосунок.",
  bad_credentials: () => "Невірний логін або ключ.",
  inactive: () => "Цей ключ вимкнено.",
  not_started: (p) => `Активація дійсна з ${humanDate(p.from)}.`,
  expired: (p) => `Термін активації закінчився ${humanDate(p.until)}.`,
  other_device: () => "Цей ключ уже використовується на іншому комп'ютері.",
  bad_period: () => "Для цього ключа неправильно вказано термін.",
  too_many: () => "Забагато невдалих спроб. Спробуйте через годину.",
  bad_request: () => "Невідома версія запиту. Оновіть застосунок.",
  offline: () =>
    "Понад добу немає зв'язку із джерелом конфігурації. Підключіть інтернет і натисніть «Оновити».",
  clock: () =>
    "Годинник комп'ютера переведено назад. Виставте правильний час і натисніть «Оновити».",
  network: () => "Не вдалося зв'язатися із джерелом конфігурації. Перевірте інтернет і спробуйте ще раз.",
  bad_response: () => "Джерело конфігурації повернуло неправильну відповідь. Повідомте адміністратора.",
  not_configured: () => "Джерело конфігурації не задано (RUNTIME_CONFIG_URL).",
};

function message(reason, payload = {}) {
  return (MESSAGES[reason] || MESSAGES.setup_required)(payload);
}

// Чи застосовна збережена конфігурація зараз. state - розшифрований вміст файла.
function evaluate(state, { nowMs, installId, publicKey }) {
  if (!state || !state.payload || !state.sig) return { ready: false, reason: "setup_required" };
  if (!verifySignature(state.payload, state.sig, publicKey)) return { ready: false, reason: "setup_required" };
  let p;
  try {
    p = JSON.parse(state.payload);
  } catch {
    return { ready: false, reason: "setup_required" };
  }
  if (p.deviceId !== installId) return { ready: false, reason: "setup_required" };

  const base = { login: p.login, from: p.from, until: p.until, contact: p.contact || "" };
  if (!p.ok) return { ...base, ready: false, reason: p.reason || "setup_required" };
  if (state.seenAt && nowMs + CLOCK_SKEW_MS < state.seenAt) return { ...base, ready: false, reason: "clock" };

  const today = kyivDate(nowMs);
  if (p.from && today < p.from) return { ...base, ready: false, reason: "not_started" };
  if (!p.until || today > p.until) return { ...base, ready: false, reason: "expired" };
  if (!state.syncedAt || nowMs - state.syncedAt > GRACE_MS) return { ...base, ready: false, reason: "offline" };

  const daysLeft = daysBetween(today, p.until);
  return {
    ...base,
    ready: true,
    daysLeft,
    warn: daysLeft < WARN_DAYS,
    offline: nowMs - state.syncedAt > REFRESH_MS + 10 * 60 * 1000,
  };
}

// --- Шифрування кешу ключем, похідним від ідентифікатора встановлення ---------
// Файл, скопійований на інший ПК, не розшифрується, а секрет на диску не лежить
// відкритим текстом.

function cacheKey(installId) {
  return crypto.createHash("sha256").update(`rc1|state|${installId}`).digest();
}

function encryptState(obj, installId) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", cacheKey(installId), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), "utf8"), cipher.final()]);
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  });
}

function decryptState(text, installId) {
  try {
    const box = JSON.parse(text);
    const decipher = crypto.createDecipheriv("aes-256-gcm", cacheKey(installId), Buffer.from(box.iv, "base64"));
    decipher.setAuthTag(Buffer.from(box.tag, "base64"));
    const out = Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]);
    return JSON.parse(out.toString("utf8"));
  } catch {
    return null;
  }
}

// --- Сервіс ------------------------------------------------------------------

function createRuntimeConfig({
  url = process.env.RUNTIME_CONFIG_URL || "",
  localKey = process.env.RUNTIME_CONFIG_KEY || "",
  publicKey = SIGN_PUBKEY,
  statePath = process.env.RUNTIME_CONFIG_CACHE || DEFAULT_STATE_PATH,
  installId = installIdFrom(readMachineId()),
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  logger = console,
} = {}) {
  const local = localKeyValid(localKey, installId, publicKey);
  if (localKey && !local) {
    logger.warn("[rc] RUNTIME_CONFIG_KEY не підходить для цього встановлення - потрібна активація");
  }

  let state = null;
  let loaded = false;
  let lastSnapshot = null;
  let lastSyncError = null;
  let syncing = null;
  const listeners = new Set();
  const timers = [];

  const load = () => {
    if (loaded) return;
    loaded = true;
    try {
      state = decryptState(fs.readFileSync(statePath, "utf8"), installId);
    } catch {
      state = null;
    }
  };

  const save = () => {
    try {
      if (!state) {
        fs.rmSync(statePath, { force: true });
        return;
      }
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, encryptState(state, installId));
    } catch (err) {
      logger.warn("[rc] кеш не збережено:", err.message);
    }
  };

  const configured = () => Boolean(url && publicKey);

  function snapshot() {
    if (local) return { ready: true, owner: true, deviceId: installId };
    load();
    if (!configured()) return { ready: false, reason: "not_configured", message: message("not_configured"), deviceId: installId };
    const s = evaluate(state, { nowMs: now(), installId, publicKey });
    return { ...s, message: s.ready ? "" : message(s.reason, s), deviceId: installId, lastCheckError: lastSyncError };
  }

  function emit() {
    const s = snapshot();
    const changed = !lastSnapshot || lastSnapshot.ready !== s.ready;
    lastSnapshot = s;
    if (changed) for (const fn of listeners) fn(s);
    return s;
  }

  async function request(login, password) {
    const nonce = crypto.randomBytes(16).toString("hex");
    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ login, password, deviceId: installId, nonce }),
        redirect: "follow",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw Object.assign(new Error(err.message), { reason: "network" });
    }
    let body;
    try {
      body = JSON.parse(await res.text());
    } catch {
      throw Object.assign(new Error(`HTTP ${res.status}: не JSON`), { reason: res.ok ? "bad_response" : "network" });
    }
    if (!verifySignature(body?.payload, body?.sig, publicKey)) {
      throw Object.assign(new Error("підпис не збігся"), { reason: "bad_response" });
    }
    const p = JSON.parse(body.payload);
    if (p.nonce !== nonce || p.deviceId !== installId) {
      throw Object.assign(new Error("відповідь не на цей запит"), { reason: "bad_response" });
    }
    return { payload: body.payload, sig: body.sig, p };
  }

  // Активація з екрана. Невдача стан не чіпає.
  async function activate(loginName, password) {
    if (local) return snapshot();
    if (!configured()) return snapshot();
    const l = String(loginName || "").trim();
    const pw = String(password || "");
    if (!l || !pw) return { ...snapshot(), ready: false, reason: "bad_credentials", message: "Введіть логін і ключ." };
    load();
    let r;
    try {
      r = await request(l, pw);
    } catch (err) {
      logger.warn("[rc] активація: немає відповіді:", err.message);
      return { ...snapshot(), ready: false, reason: err.reason, message: message(err.reason) };
    }
    if (!r.p.ok) return { ...snapshot(), ready: false, reason: r.p.reason, message: message(r.p.reason, r.p) };
    const t = now();
    state = { login: l, password: pw, payload: r.payload, sig: r.sig, syncedAt: t, seenAt: t };
    lastSyncError = null;
    save();
    logger.log(`[rc] активовано: ${l}, до ${r.p.until}`);
    return emit();
  }

  // Повторне звірення збереженого ключа із джерелом.
  async function refresh() {
    if (local || !configured()) return snapshot();
    load();
    if (!state?.login || !state?.password) return snapshot();
    if (syncing) return syncing;
    syncing = (async () => {
      try {
        const r = await request(state.login, state.password);
        const t = now();
        state = { ...state, payload: r.payload, sig: r.sig, syncedAt: t, seenAt: Math.max(t, state.seenAt || 0) };
        if (!r.p.ok && r.p.reason === "bad_credentials") state = null;
        lastSyncError = null;
        save();
      } catch (err) {
        lastSyncError = message(err.reason);
        logger.warn("[rc] звірення не вдалось:", err.message);
      } finally {
        syncing = null;
      }
      return emit();
    })();
    return syncing;
  }

  function reset() {
    if (local) return snapshot();
    load();
    state = null;
    lastSyncError = null;
    save();
    return emit();
  }

  function touch() {
    if (local || !state) return;
    const t = now();
    if (t > (state.seenAt || 0)) {
      state.seenAt = t;
      save();
    }
  }

  function start() {
    load();
    emit();
    if (local) {
      logger.log("[rc] локальна конфігурація");
      return;
    }
    refresh();
    timers.push(setInterval(() => refresh(), REFRESH_MS));
    timers.push(
      setInterval(() => {
        if (snapshot().ready) touch();
        emit();
      }, TICK_MS),
    );
    for (const t of timers) t.unref?.();
  }

  function stop() {
    while (timers.length) clearInterval(timers.pop());
  }

  return {
    snapshot,
    ready: () => snapshot().ready,
    activate,
    reset,
    refresh,
    start,
    stop,
    onChange: (fn) => listeners.add(fn),
    deviceId: installId,
    isLocal: local,
  };
}

let instance = null;
function get() {
  if (!instance) instance = createRuntimeConfig();
  return instance;
}

module.exports = {
  get,
  createRuntimeConfig,
  evaluate,
  kyivDate,
  humanDate,
  daysBetween,
  installIdFrom,
  readMachineId,
  verifySignature,
  sign,
  localKeyFor,
  localKeyValid,
  encryptState,
  decryptState,
  message,
  SIGN_PUBKEY,
  GRACE_MS,
  REFRESH_MS,
};
