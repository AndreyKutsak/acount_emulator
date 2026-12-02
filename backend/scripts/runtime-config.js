#!/usr/bin/env node
// Обслуговування віддаленої конфігурації (для адміністратора).
//
//   npm run rc:keygen             створити пару ключів (один раз)
//   npm run rc:local              ключ локального режиму для ЦЬОГО встановлення, у .env
//   npm run rc:local -- --print   лише показати, .env не чіпати
//   npm run rc:local -- --device <id встановлення>   ключ для іншого встановлення
//
// Секретний ключ лежить поза папкою проєкту (~/.treds-rc), щоб не потрапити в git
// і до користувачів разом із кодом. Хто має секретний ключ, той підписує будь-яку
// конфігурацію - не передавайте його.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const rc = require("../src/services/runtimeConfig");

const KEY_DIR = process.env.RC_KEY_DIR || path.join(os.homedir(), ".treds-rc");
const PRIVATE_KEY = path.join(KEY_DIR, "private-key.pem");
const PUBLIC_KEY = path.join(KEY_DIR, "public-key.pem");
const ENDPOINT_KEY = path.join(KEY_DIR, "endpoint-private-key.txt");
const SERVICE_FILE = path.join(__dirname, "..", "src", "services", "runtimeConfig.js");
const ENV_FILE = path.join(__dirname, "..", ".env");

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function readPrivateKey() {
  if (!fs.existsSync(PRIVATE_KEY)) {
    console.error(`Немає ключа ${PRIVATE_KEY}. Спершу: npm run rc:keygen`);
    process.exit(1);
  }
  return fs.readFileSync(PRIVATE_KEY, "utf8");
}

// Вшитий у runtimeConfig.js відкритий ключ замінюється на новий.
function embedPublicKey(publicKey) {
  const src = fs.readFileSync(SERVICE_FILE, "utf8");
  const next = src.replace(
    /const SIGN_PUBKEY = `[^`]*`;/,
    "const SIGN_PUBKEY = `" + publicKey.trim() + "\n`;",
  );
  if (next === src) throw new Error("не знайдено SIGN_PUBKEY у runtimeConfig.js");
  fs.writeFileSync(SERVICE_FILE, next);
}

function keygen() {
  if (fs.existsSync(PRIVATE_KEY) && !flag("--force")) {
    console.error(
      `Ключ уже є: ${PRIVATE_KEY}.\n` +
        "Новий ключ зробить недійсними всі активації й локальні ключі. Якщо треба - --force.",
    );
    process.exit(1);
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  fs.mkdirSync(KEY_DIR, { recursive: true });
  fs.writeFileSync(PRIVATE_KEY, privateKey, { mode: 0o600 });
  fs.writeFileSync(PUBLIC_KEY, publicKey);
  fs.writeFileSync(ENDPOINT_KEY, privateKey.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), { mode: 0o600 });
  embedPublicKey(publicKey);
  console.log(`Секретний ключ:        ${PRIVATE_KEY}`);
  console.log(`Для джерела (одним рядком): ${ENDPOINT_KEY}`);
  console.log(`Відкритий ключ вшито в: ${SERVICE_FILE}`);
  console.log("\nДалі: npm run rc:local - щоб це встановлення працювало локально.");
}

function setEnv(file, name, value) {
  let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const line = `${name}=${value}`;
  const re = new RegExp(`^${name}=.*$`, "m");
  if (re.test(text)) text = text.replace(re, line);
  else text = `${text}${text && !text.endsWith(eol) ? eol : ""}${eol}# Локальний режим цього встановлення (npm run rc:local)${eol}${line}${eol}`;
  fs.writeFileSync(file, text);
}

function localKey() {
  const privateKey = readPrivateKey();
  const id = option("--device") || rc.installIdFrom(rc.readMachineId());
  if (!/^[0-9a-f]{32}$/.test(id)) {
    console.error("id встановлення - 32 символи 0-9a-f (видно на екрані активації).");
    process.exit(1);
  }
  const key = rc.localKeyFor(id, privateKey);
  if (!rc.localKeyValid(key, id, rc.SIGN_PUBKEY)) {
    console.error("Секретний ключ не пара до вшитого відкритого. Ключі з різних keygen?");
    process.exit(1);
  }
  console.log(`id встановлення: ${id}`);
  if (flag("--print") || option("--device")) {
    console.log(`RUNTIME_CONFIG_KEY=${key}`);
    return;
  }
  setEnv(ENV_FILE, "RUNTIME_CONFIG_KEY", key);
  console.log(`Записано RUNTIME_CONFIG_KEY у ${ENV_FILE}. Перезапустіть backend.`);
}

if (cmd === "keygen") keygen();
else if (cmd === "local") localKey();
else {
  console.log("Команди: keygen | local [--print] [--device <id>]");
  process.exit(1);
}
