// HTTP-рівень: валідація, коди відповідей і те, що паролі ніколи не потрапляють у відповіді API.
// Модель Mongoose підставлена в пам'яті - тест не торкається бази.
const assert = require("node:assert/strict");
const { test, before, after } = require("node:test");
const express = require("express");

process.env.CREDENTIALS_SECRET = "test-secret";

const store = [];
let seq = 0;
class FakeReg {
  constructor(data) {
    Object.assign(this, { status: "new", attempts: 0, stage: "", lastError: "", codeRequestedAt: null, _id: `id${++seq}`, ...data });
    this.mail = { host: "", port: 993, secure: true, user: "", passwordEncrypted: "", ...(data.mail || {}) };
  }
  toObject() {
    return JSON.parse(JSON.stringify(this));
  }
  async save() {}
  async deleteOne() {
    store.splice(store.indexOf(this), 1);
  }
  static async create(data) {
    const email = String(data.email).trim().toLowerCase();
    if (store.some((r) => r.email === email)) throw Object.assign(new Error("dup"), { code: 11000 });
    const rec = new FakeReg({ ...data, email });
    store.push(rec);
    return rec;
  }
  static async findById(id) {
    return store.find((r) => r._id === id) || null;
  }
  static find() {
    return { sort: async () => [...store].reverse() };
  }
}
FakeReg.STATUSES = ["new", "in_progress", "awaiting_code", "registered", "used", "failed"];
FakeReg.AVAILABLE = ["new", "failed"];
FakeReg.RUNNING = ["in_progress", "awaiting_code"];

const modelPath = require.resolve("../src/models/Registration");
require.cache[modelPath] = { id: modelPath, filename: modelPath, loaded: true, exports: FakeReg };

// Сервіс-заглушка: запуск і код імітуємо, щоб перевірити лише HTTP-шар.
const registration = require("../src/services/registration");
const calls = [];
const fakeService = {
  isActive: (id) => calls.some((c) => c[0] === "start" && c[1].record._id === id),
  async start(opts) {
    const rec = opts.id ? await FakeReg.findById(opts.id) : store.find((r) => r.status === "new");
    if (!rec) throw Object.assign(new Error("Немає незареєстрованих записів"), { status: 404 });
    rec.status = "in_progress";
    calls.push(["start", { record: rec, opts }]);
    return { record: rec, done: Promise.resolve() };
  },
  submitCode(id, code) {
    if (!fakeService.isActive(id)) throw Object.assign(new Error("Реєстрація зараз не виконується"), { status: 409 });
    if (!/^\w{4,10}$/.test(code || "")) throw Object.assign(new Error("Код має бути 4-10 символів"), { status: 400 });
    calls.push(["code", id, code]);
  },
  async cancel() {},
};
registration.getService = () => fakeService;

const routes = require("../src/routes/registrationRoutes");
const { notFound, errorHandler } = require("../src/middleware/errorHandler");

let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/registrations", routes);
  app.use(notFound);
  app.use(errorHandler);
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}/api/registrations`;
});
after(() => server.close());

const call = async (method, path, body) => {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  return { status: res.status, body: JSON.parse(raw), raw };
};

const valid = { email: "Anna@Gmail.com ", password: "S3cretPass!", firstName: "Anna", lastName: "Koval", mail: { password: "MailAppPass1" } };

test("створення: паролі шифруються й не повертаються, пошта нормалізується", async () => {
  const r = await call("POST", "/", valid);
  assert.equal(r.status, 201);
  assert.equal(r.body.email, "anna@gmail.com");
  assert.equal(r.body.mail.passwordSet, true);
  assert.equal(r.body.canStart, true);
  for (const secret of ["S3cretPass!", "MailAppPass1", "passwordEncrypted"]) assert.ok(!r.raw.includes(secret), `у відповіді є ${secret}`);
  const saved = store[0];
  assert.notEqual(saved.passwordEncrypted, "S3cretPass!");
  assert.match(saved.passwordEncrypted, /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/, "AES-GCM iv:tag:data");
  assert.notEqual(saved.mail.passwordEncrypted, "MailAppPass1");
});

test("список теж без паролів", async () => {
  const r = await call("GET", "/");
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 1);
  assert.ok(!r.raw.includes("S3cretPass!") && !r.raw.includes("passwordEncrypted"));
});

test("валідація: пошта, пароль, ім'я; дубль пошти - 409", async () => {
  assert.equal((await call("POST", "/", { ...valid, email: "not-an-email" })).status, 400);
  assert.equal((await call("POST", "/", { ...valid, email: "x@y.com", password: "123" })).status, 400);
  assert.equal((await call("POST", "/", { ...valid, email: "x@y.com", firstName: " " })).status, 400);
  const dup = await call("POST", "/", valid);
  assert.equal(dup.status, 409);
  assert.match(dup.body.message, /вже додана/);
});

test("зміна запису: порожній пароль скриньки не стирає старий, clearPassword стирає", async () => {
  const id = store[0]._id;
  const before = store[0].mail.passwordEncrypted;
  const r = await call("PUT", `/${id}`, { firstName: "Hanna", mail: { host: "imap.example.com" } });
  assert.equal(r.status, 200);
  assert.equal(store[0].firstName, "Hanna");
  assert.equal(store[0].mail.host, "imap.example.com");
  assert.equal(store[0].mail.passwordEncrypted, before);
  await call("PUT", `/${id}`, { mail: { clearPassword: true } });
  assert.equal(store[0].mail.passwordEncrypted, "");
  assert.equal((await call("PUT", "/nope", {})).status, 404);
});

test("start: 202 і запис; без вільних - 404 (не 500); код і статус", async () => {
  const id = store[0]._id;
  const ok = await call("POST", "/start", { id, serial: "emu-1" });
  assert.equal(ok.status, 202);
  assert.equal(ok.body.status, "in_progress");
  assert.equal(calls[0][1].opts.serial, "emu-1");
  assert.equal(ok.body.running, true);

  const none = await call("POST", "/start", {});
  assert.equal(none.status, 404);
  assert.match(none.body.message, /Немає незареєстрованих/);

  assert.equal((await call("POST", `/${id}/code`, { code: "12" })).status, 400);
  assert.equal((await call("POST", `/${id}/code`, { code: "482913" })).status, 200);
  assert.deepEqual(calls.at(-1), ["code", id, "482913"]);
  assert.equal((await call("POST", "/other/code", { code: "482913" })).status, 409);
});

test("поки реєстрація йде, запис не змінюється, не видаляється і статус не міняється", async () => {
  const id = store[0]._id;
  assert.equal((await call("PUT", `/${id}`, { firstName: "X" })).status, 409);
  assert.equal((await call("DELETE", `/${id}`)).status, 409);
  assert.equal((await call("PATCH", `/${id}/status`, { status: "new" })).status, 409);
});

test("ручний статус: лише дозволені; повернення в new скидає спроби й помилку", async () => {
  const rec = await FakeReg.create({ email: "u@used.com", passwordEncrypted: "x", firstName: "U" });
  Object.assign(rec, { status: "used", attempts: 3, lastError: "boom", codeRequestedAt: new Date() });
  assert.equal((await call("PATCH", `/${rec._id}/status`, { status: "in_progress" })).status, 400);
  const r = await call("PATCH", `/${rec._id}/status`, { status: "new" });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, "new");
  assert.equal(rec.attempts, 0);
  assert.equal(rec.lastError, "");
  assert.equal(rec.codeRequestedAt, null);
  assert.equal(r.body.canStart, true);
  assert.equal((await call("DELETE", `/${rec._id}`)).status, 200);
});
