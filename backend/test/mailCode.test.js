const assert = require("node:assert/strict");
const { test } = require("node:test");
const { extractCode, resolveImap, findCode } = require("../src/services/mailCode");

test("код із теми листа Instagram", () => {
  assert.equal(extractCode("123456 is your Instagram code", ""), "123456");
  assert.equal(extractCode("Your code: 654321 - Threads", ""), "654321");
});

test("код із тексту: біля слова code/код, інакше шестизначне число", () => {
  assert.equal(extractCode("Confirm your email", "Hi Anna,\nEnter this confirmation code: 482913\nThanks"), "482913");
  assert.equal(extractCode("Підтвердження", "Ваш код підтвердження 7788"), "7788");
  assert.equal(extractCode("Welcome", "your number is 111222 ok"), "111222");
});

test("коду немає або число завелике/мале - null", () => {
  assert.equal(extractCode("Welcome to Threads", "Thanks for joining, 2026"), null);
  assert.equal(extractCode("x", "order 1234567890"), null);
});

test("IMAP: хост за доменом пошти, свій хост має пріоритет, без пароля - null", () => {
  assert.deepEqual(resolveImap("a@gmail.com", {}, "pw"), { host: "imap.gmail.com", port: 993, secure: true, user: "a@gmail.com", pass: "pw" });
  assert.equal(resolveImap("a@my-domain.org", { host: "mail.my-domain.org", port: 143, secure: false, user: "box" }, "pw").host, "mail.my-domain.org");
  assert.equal(resolveImap("a@my-domain.org", {}, "pw"), null);
  assert.equal(resolveImap("a@gmail.com", {}, ""), null);
});

// Підставна скринька: повідомлення від новішого до старішого вибираються з кінця списку uid.
function fakeClient(messages, { failConnect } = {}) {
  const state = { released: false, loggedOut: false };
  const client = {
    state,
    on() {},
    async connect() {
      if (failConnect) throw failConnect;
    },
    async getMailboxLock() {
      return { release: () => (state.released = true) };
    },
    async search() {
      return messages.map((_, i) => i + 1);
    },
    async fetchOne(uid) {
      return messages[uid - 1];
    },
    async logout() {
      state.loggedOut = true;
    },
  };
  return client;
}
const msg = (from, subject, at) => ({ envelope: { from: [{ address: from }], subject }, internalDate: new Date(at), source: subject });
const parse = async (source) => ({ subject: source, text: "" });
const cfg = { host: "imap.gmail.com", port: 993, secure: true, user: "a@gmail.com", pass: "x" };
const since = new Date("2026-12-02T10:00:00Z");

test("беремо найсвіжіший код від платформи, чужі й старі листи ігноруємо", async () => {
  const client = fakeClient([
    msg("no-reply@mail.instagram.com", "111111 is your Instagram code", "2026-12-02T09:00:00Z"),   // до since
    msg("shop@example.com", "999999 is your promo code", "2026-12-02T10:05:00Z"),                   // чужий відправник
    msg("security@mail.instagram.com", "222222 is your Instagram code", "2026-12-02T10:03:00Z"),
    msg("security@mail.instagram.com", "333333 is your Instagram code", "2026-12-02T10:06:00Z"),
  ]);
  const code = await findCode(cfg, { since, createClient: () => client, parse });
  assert.equal(code, "333333");
  assert.equal(client.state.released, true);
  assert.equal(client.state.loggedOut, true);
});

test("листа ще немає - null, з'єднання закривається", async () => {
  const client = fakeClient([msg("shop@example.com", "123456 promo", "2026-12-02T10:05:00Z")]);
  assert.equal(await findCode(cfg, { since, createClient: () => client, parse }), null);
  assert.equal(client.state.loggedOut, true);
});

test("відмова входу пояснюється (пароль застосунку), інші збої - з хостом", async () => {
  const auth = fakeClient([], { failConnect: Object.assign(new Error("denied"), { authenticationFailed: true }) });
  await assert.rejects(findCode(cfg, { since, createClient: () => auth, parse }), /пароль застосунку/);
  const net = fakeClient([], { failConnect: new Error("ECONNREFUSED") });
  await assert.rejects(findCode(cfg, { since, createClient: () => net, parse }), /imap\.gmail\.com.*ECONNREFUSED/);
});
