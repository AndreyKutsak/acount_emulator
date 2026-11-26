const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const RC = require("../src/services/runtimeConfig");

// Пара ключів тесту; відкритий підміняємо вшитому через параметр publicKey.
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const DEVICE = "a".repeat(32);
const OTHER = "b".repeat(32);
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-11-21T10:00:00Z"); // 12:00 за Києвом

// Функція рішення із джерела конфігурації - той самий код, що працює в Google.
const gs = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../../tools/remote-config/config-endpoint.gs"), "utf8"), gs);

function makeSheet(rows) {
  const values = [["login", "password", "from", "until", "active", "note"], ...rows.map((r) => [...r])];
  return {
    values,
    set(r, c, v) {
      values[r][c] = v;
    },
    addColumn(name) {
      values[0].push(name);
      for (let i = 1; i < values.length; i++) values[i].push("");
      return values[0].length - 1;
    },
  };
}

function cache() {
  const m = new Map();
  return { get: (k) => m.get(k) ?? null, put: (k, v) => m.set(k, v) };
}

function fakeEndpoint(sheet, { clock, signKey = privateKey, tamper } = {}) {
  const fails = cache();
  const endpoint = {
    down: false,
    fetch: async (url, opts) => {
      if (endpoint.down) throw new Error("ECONNREFUSED");
      const req = JSON.parse(opts.body);
      const now = new Date(clock());
      let result = gs.decide(sheet, req, {
        now,
        today: RC.kyivDate(now.getTime()),
        fails,
        formatDate: (d) => RC.kyivDate(d.getTime()),
      });
      result = { ...result, contact: "@owner" };
      if (tamper) result = tamper(result);
      const payload = JSON.stringify(result);
      return { ok: true, status: 200, text: async () => JSON.stringify({ payload, sig: RC.sign(payload, signKey) }) };
    },
  };
  return endpoint;
}

function setup(rows, opts = {}) {
  let t = opts.start ?? T0;
  const clock = () => t;
  const sheet = makeSheet(rows);
  const endpoint = fakeEndpoint(sheet, { clock, ...opts.endpoint });
  const statePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rc-")), "cache.json");
  const make = (extra = {}) =>
    RC.createRuntimeConfig({
      url: "https://example.test/exec",
      localKey: "",
      publicKey,
      statePath,
      installId: DEVICE,
      fetchImpl: endpoint.fetch,
      now: clock,
      logger: { log() {}, warn() {} },
      ...opts.rc,
      ...extra,
    });
  return { sheet, endpoint, statePath, make, rc: make(), advance: (ms) => (t += ms) };
}

const ROW = ["ivan", "Qw7-kd2", "2026-11-01", "2026-12-31", "", ""];

test("локальний ключ цього встановлення - готово; з іншого - ні", () => {
  const key = RC.localKeyFor(DEVICE, privateKey);
  const l = RC.createRuntimeConfig({ localKey: key, publicKey, installId: DEVICE, url: "", logger: { log() {}, warn() {} } });
  assert.equal(l.snapshot().ready, true);
  assert.equal(l.snapshot().owner, true);
  const copied = RC.createRuntimeConfig({ localKey: key, publicKey, installId: OTHER, url: "", logger: { log() {}, warn() {} } });
  assert.equal(copied.snapshot().ready, false);
  const made = RC.createRuntimeConfig({ localKey: "true", publicKey, installId: DEVICE, url: "", logger: { log() {}, warn() {} } });
  assert.equal(made.snapshot().ready, false);
});

test("без джерела - не готово", () => {
  const rc = RC.createRuntimeConfig({ url: "", publicKey, installId: DEVICE, logger: { log() {}, warn() {} } });
  assert.equal(rc.snapshot().reason, "not_configured");
});

test("активація: дійсний ключ у вікні - готово, прив'язка до встановлення", async () => {
  const { rc, sheet } = setup([ROW]);
  assert.equal(rc.snapshot().reason, "setup_required");
  const s = await rc.activate("Ivan", "Qw7-kd2");
  assert.equal(s.ready, true);
  assert.equal(s.until, "2026-12-31");
  assert.equal(s.daysLeft, 40);
  assert.equal(s.warn, false);
  assert.equal(sheet.values[1][sheet.values[0].indexOf("device")], DEVICE);
});

test("невірний ключ, вимкнений, інше встановлення, вікно", async () => {
  assert.equal((await setup([ROW]).rc.activate("ivan", "bad")).reason, "bad_credentials");
  assert.equal((await setup([ROW]).rc.activate("petro", "Qw7-kd2")).reason, "bad_credentials");
  assert.equal((await setup([[...ROW.slice(0, 4), "ні", ""]]).rc.activate("ivan", "Qw7-kd2")).reason, "inactive");
  const bound = setup([ROW]);
  bound.sheet.addColumn("device");
  bound.sheet.values[1][6] = OTHER;
  assert.equal((await bound.rc.activate("ivan", "Qw7-kd2")).reason, "other_device");
  const later = await setup([["ivan", "Qw7-kd2", "2026-12-01", "2026-12-31", "", ""]]).rc.activate("ivan", "Qw7-kd2");
  assert.equal(later.reason, "not_started");
  assert.match(later.message, /01\.12\.2026/);
  const old = await setup([["ivan", "Qw7-kd2", "01.10.2026", "31.10.2026", "", ""]]).rc.activate("ivan", "Qw7-kd2");
  assert.equal(old.reason, "expired");
  assert.match(old.message, /31\.10\.2026/);
});

test("ключ-число й дата-клітинка", async () => {
  const { rc } = setup([["olena", 123456, new Date("2026-11-20T00:00:00+02:00"), new Date("2026-11-27T00:00:00+02:00"), true, ""]]);
  const s = await rc.activate("olena", "123456");
  assert.equal(s.ready, true);
  assert.equal(s.until, "2026-11-27");
});

test("останні дні - попередження, після кінця вікна - недоступно без звірення", async () => {
  const env = setup([["ivan", "Qw7-kd2", "2026-11-01", "2026-11-23", "", ""]]);
  assert.equal((await env.rc.activate("ivan", "Qw7-kd2")).warn, true);
  env.advance(2 * DAY);
  const last = await env.rc.refresh();
  assert.equal(last.ready, true);
  assert.equal(last.daysLeft, 0);
  env.endpoint.down = true;
  env.advance(DAY);
  assert.equal(env.rc.snapshot().reason, "expired");
});

test("вікно продовжили в таблиці - підхоплюється при звіренні", async () => {
  const env = setup([["ivan", "Qw7-kd2", "2026-11-01", "2026-11-21", "", ""]]);
  await env.rc.activate("ivan", "Qw7-kd2");
  env.advance(DAY);
  assert.equal(env.rc.snapshot().reason, "expired");
  env.sheet.values[1][3] = "2026-12-31";
  assert.equal((await env.rc.refresh()).ready, true);
});

test("ключ вимкнули чи змінили - недоступно при звіренні", async () => {
  const env = setup([ROW]);
  await env.rc.activate("ivan", "Qw7-kd2");
  env.sheet.values[1][4] = "ні";
  assert.equal((await env.rc.refresh()).reason, "inactive");
  env.sheet.values[1][4] = "";
  env.sheet.values[1][1] = "new-pass";
  assert.equal((await env.rc.refresh()).reason, "setup_required");
});

test("без мережі: доба за останньою відповіддю, далі - ні", async () => {
  const env = setup([ROW]);
  await env.rc.activate("ivan", "Qw7-kd2");
  env.endpoint.down = true;
  env.advance(20 * 60 * 60 * 1000);
  assert.equal((await env.rc.refresh()).ready, true);
  env.advance(5 * 60 * 60 * 1000);
  assert.equal((await env.rc.refresh()).reason, "offline");
  env.endpoint.down = false;
  assert.equal((await env.rc.refresh()).ready, true);
});

test("годинник переведено назад - зупинка", async () => {
  const env = setup([ROW]);
  await env.rc.activate("ivan", "Qw7-kd2");
  env.advance(2 * 60 * 60 * 1000);
  await env.rc.refresh();
  env.advance(-3 * 60 * 60 * 1000);
  assert.equal(env.rc.snapshot().reason, "clock");
});

test("активація зберігається між запусками, кеш з іншого встановлення не читається", async () => {
  const env = setup([ROW]);
  await env.rc.activate("ivan", "Qw7-kd2");
  assert.equal(env.make().snapshot().ready, true);
  assert.equal(env.make({ installId: OTHER }).snapshot().ready, false);
  assert.ok(!fs.readFileSync(env.statePath, "utf8").includes("Qw7-kd2"));
});

test("підроблена відповідь не приймається", async () => {
  const { privateKey: fakeKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  assert.equal((await setup([ROW], { endpoint: { signKey: fakeKey } }).rc.activate("ivan", "Qw7-kd2")).reason, "bad_response");
  const replay = setup([ROW], { endpoint: { tamper: (r) => ({ ...r, nonce: "old" }) } });
  assert.equal((await replay.rc.activate("ivan", "Qw7-kd2")).reason, "bad_response");

  const env = setup([ROW]);
  await env.rc.activate("ivan", "Qw7-kd2");
  const state = RC.decryptState(fs.readFileSync(env.statePath, "utf8"), DEVICE);
  state.payload = state.payload.replace("2026-12-31", "2099-12-31");
  fs.writeFileSync(env.statePath, RC.encryptState(state, DEVICE));
  assert.equal(env.make().snapshot().ready, false);
});

test("перебір ключів обмежено", async () => {
  const env = setup([ROW]);
  for (let i = 0; i < 10; i++) await env.rc.activate("ivan", `bad${i}`);
  assert.equal((await env.rc.activate("ivan", "Qw7-kd2")).reason, "too_many");
});

test("скидання й сповіщення про зміну готовності", async () => {
  const env = setup([ROW]);
  const seen = [];
  env.rc.onChange((s) => seen.push(s.ready));
  await env.rc.activate("ivan", "Qw7-kd2");
  env.rc.reset();
  assert.deepEqual(seen, [true, false]);
  assert.equal(fs.existsSync(env.statePath), false);
});

test("київська дата на межі доби", () => {
  assert.equal(RC.kyivDate(Date.parse("2026-11-21T21:59:00Z")), "2026-11-21");
  assert.equal(RC.kyivDate(Date.parse("2026-11-21T22:01:00Z")), "2026-11-22");
});
