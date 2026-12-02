const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createService, parseSummary, redact, MAX_ATTEMPTS } = require("../src/services/registration");
const realMail = require("../src/services/mailCode");

const tick = () => new Promise((r) => setImmediate(r));
const summary = (status, message, steps = 5) => `Підсумок: статус=${status} кроків=${steps} повідомлення=${message}`;

function makeRecord(over = {}) {
  return {
    _id: over._id || "r1",
    platform: "threads",
    email: "anna@gmail.com",
    passwordEncrypted: "enc:S3cretPass!",
    firstName: "Anna",
    lastName: "Koval",
    username: "",
    birthDate: "",
    mail: { host: "", port: 993, secure: true, user: "", passwordEncrypted: "" },
    status: "new",
    attempts: 0,
    lastError: "",
    stage: "",
    codeRequestedAt: null,
    createdAt: 1,
    ...over,
  };
}

// Репозиторій у пам'яті з тією ж поведінкою claim, що й у mongoRepo.
function makeRepo(records) {
  const all = records.map(makeRecord);
  const eligible = (r) => ["new", "failed"].includes(r.status) && r.attempts < MAX_ATTEMPTS;
  const claim = (r, serial) => {
    if (!r) return null;
    Object.assign(r, { status: "in_progress", stage: "Запуск", lastError: "", codeRequestedAt: null, serial: serial || "" });
    r.attempts += 1;
    return r;
  };
  return {
    all,
    get: async (id) => all.find((r) => r._id === id) || null,
    claimById: async (id, serial) => claim(all.find((r) => r._id === id && eligible(r)), serial),
    claimNext: async (serial) => claim([...all].sort((a, b) => a.createdAt - b.createdAt).find(eligible), serial),
    patch: async (id, fields) => Object.assign(all.find((r) => r._id === id), fields),
    recoverStale: async () => 0,
  };
}

// Міст: кожен agentRun одразу «завершується» наступним сценарієм з черги.
function makeBridge(scenarios) {
  const calls = [];
  let n = 0;
  let current = null;
  return {
    calls,
    stopped: 0,
    agentRun: async (req) => {
      calls.push(req);
      current = { started: ++n, log: scenarios.shift() };
      return { started: current.started };
    },
    agentStatus: async () => ({ running: false, returncode: 0, started: current?.started, log: current?.log || [] }),
    agentStop: async function () {
      this.stopped += 1;
      return { stopped: true };
    },
  };
}

function setup({ records = [makeRecord()], scenarios, mail, config } = {}) {
  const repo = makeRepo(records);
  const bridge = makeBridge(scenarios);
  const accounts = [];
  const service = createService({
    repo,
    bridge,
    mail: mail || { resolveImap: realMail.resolveImap, findCode: async () => null },
    crypto: { decrypt: (s) => s.replace(/^enc:/, "") },
    createAccount: async (data) => {
      const acc = { _id: "acc1", ...data };
      accounts.push(acc);
      return acc;
    },
    sleep: tick,
    config: { pollMs: 0, mailPollMs: 0, agentTimeoutMs: 5000, codeTimeoutMs: 300, ...config },
  });
  return { repo, bridge, accounts, service };
}

const mailRec = { mail: { host: "", port: 993, secure: true, user: "", passwordEncrypted: "enc:mailpw" } };

test("IMAP: форма -> код із пошти -> введення коду -> registered і створений акаунт", async () => {
  const { repo, bridge, accounts, service } = setup({
    records: [makeRecord(mailRec)],
    scenarios: [[summary("FINISHED", "code screen")], [summary("FINISHED", "home feed")]],
    mail: { resolveImap: realMail.resolveImap, findCode: async () => "482913" },
  });
  const { done } = await service.start({ serial: "emu-1" });
  await done;

  const rec = repo.all[0];
  assert.equal(rec.status, "registered");
  assert.equal(rec.socialAccount, "acc1");
  assert.ok(rec.codeRequestedAt, "після запиту коду пошта вважається використаною");
  assert.equal(accounts[0].authStatus, "authorized");
  assert.equal(accounts[0].username, "anna");
  assert.equal(accounts[0].displayName, "Anna Koval");
  assert.equal(accounts[0].passwordEncrypted, "enc:S3cretPass!");

  assert.equal(bridge.calls.length, 2);
  assert.deepEqual(bridge.calls[0].data, { email: "anna@gmail.com", password: "S3cretPass!", first_name: "Anna", last_name: "Koval" });
  assert.deepEqual(bridge.calls[1].data, { code: "482913" });
  assert.equal(bridge.calls[0].serial, "emu-1");
  assert.deepEqual(bridge.calls[0].apps, ["com.instagram.barcelona"]);
  assert.match(bridge.calls[0].goal, /EMAIL/);
  assert.match(bridge.calls[0].goal, /Do NOT enter any code/);
});

test("логін, якщо заданий, іде агенту; дата народження - у завданні", async () => {
  const { bridge, service } = setup({
    records: [makeRecord({ ...mailRec, username: "anna.k", birthDate: "1995-04-17" })],
    scenarios: [[summary("FAILED", "stop")]],
  });
  await (await service.start({})).done;
  assert.equal(bridge.calls[0].data.username, "anna.k");
  assert.match(bridge.calls[0].goal, /1995-04-17/);
});

test("без пароля скриньки код вводиться вручну (статус awaiting_code)", async () => {
  const { repo, bridge, service } = setup({
    scenarios: [[summary("FINISHED", "code screen")], [summary("FINISHED", "home")]],
  });
  const { done } = await service.start({ id: "r1" });
  while (repo.all[0].status !== "awaiting_code") await tick();
  assert.match(repo.all[0].stage, /вручну/);
  assert.throws(() => service.submitCode("r1", "ab"), /4-10/);
  service.submitCode("r1", " 135790 ");
  await done;
  assert.equal(repo.all[0].status, "registered");
  assert.deepEqual(bridge.calls[1].data, { code: "135790" });
  assert.throws(() => service.submitCode("r1", "135790"), /не виконується/);
});

test("збій форми до запиту коду -> failed, пошту можна пробувати знову", async () => {
  const { repo, service } = setup({ scenarios: [[summary("FAILED", "email already registered")]] });
  await (await service.start({})).done;
  const rec = repo.all[0];
  assert.equal(rec.status, "failed");
  assert.equal(rec.codeRequestedAt, null);
  assert.match(rec.lastError, /email already registered/);
  assert.equal(rec.attempts, 1);
  assert.ok(await repo.claimNext(), "failed знову доступний для автовибору");
});

test("код не прийшов -> used: пошта спалена й автоматично більше не береться", async () => {
  const { repo, service } = setup({ scenarios: [[summary("FINISHED", "code screen")]] });
  await (await service.start({})).done;
  const rec = repo.all[0];
  assert.equal(rec.status, "used");
  assert.match(rec.lastError, /не отримано/);
  assert.equal(await repo.claimNext(), null);
});

test("введений код відхилено -> used; у помилку не потрапляють ні пароль, ні код", async () => {
  const { repo, service } = setup({
    records: [makeRecord(mailRec)],
    scenarios: [[summary("FINISHED", "code screen")], [summary("FAILED", "code 482913 wrong for S3cretPass!")]],
    mail: { resolveImap: realMail.resolveImap, findCode: async () => "482913" },
  });
  await (await service.start({})).done;
  const rec = repo.all[0];
  assert.equal(rec.status, "used");
  assert.ok(!rec.lastError.includes("482913"), rec.lastError);
  assert.ok(!rec.lastError.includes("S3cretPass!"), rec.lastError);
  assert.match(rec.lastError, /\*\*\*/);
});

test("помилка IMAP не зупиняє очікування: код можна ввести вручну", async () => {
  const { repo, service } = setup({
    records: [makeRecord(mailRec)],
    scenarios: [[summary("FINISHED", "code screen")], [summary("FINISHED", "home")]],
    mail: {
      resolveImap: realMail.resolveImap,
      findCode: async () => {
        throw new Error("IMAP: пошта відхилила вхід");
      },
    },
    config: { codeTimeoutMs: 5000 },
  });
  const { done } = await service.start({});
  while (!/відхилила вхід/.test(repo.all[0].stage)) await tick();
  service.submitCode("r1", "246810");
  await done;
  assert.equal(repo.all[0].status, "registered");
});

test("автовибір бере лише new/failed, найстаріший першим; зареєстровані й використані пропускає", async () => {
  const { repo } = setup({
    records: [
      makeRecord({ _id: "a", status: "registered", createdAt: 1 }),
      makeRecord({ _id: "b", status: "used", createdAt: 2 }),
      makeRecord({ _id: "c", status: "failed", createdAt: 4 }),
      makeRecord({ _id: "d", status: "new", createdAt: 3 }),
      makeRecord({ _id: "e", status: "failed", attempts: MAX_ATTEMPTS, createdAt: 0 }),
    ],
  });
  assert.equal((await repo.claimNext())._id, "d");
  assert.equal((await repo.get("c")).status, "failed");
  assert.equal((await repo.claimNext())._id, "c");
  assert.equal(await repo.claimNext(), null);
});

test("start: немає вільних записів - 404; чужий статус - 409; невідомий id - 404", async () => {
  const none = setup({ records: [makeRecord({ status: "registered" })], scenarios: [] });
  await assert.rejects(none.service.start({}), (e) => e.status === 404 && /Немає незареєстрованих/.test(e.message));
  await assert.rejects(none.service.start({ id: "r1" }), (e) => e.status === 409 && /registered/.test(e.message));
  await assert.rejects(none.service.start({ id: "zzz" }), (e) => e.status === 404);
});

test("один пристрій - одна реєстрація; після завершення пристрій вільний", async () => {
  const { service, repo } = setup({
    records: [makeRecord({ _id: "a" }), makeRecord({ _id: "b", email: "b@gmail.com" })],
    scenarios: [[summary("FAILED", "x")], [summary("FAILED", "y")]],
  });
  const first = await service.start({ id: "a", serial: "emu-1" });
  await assert.rejects(service.start({ id: "b", serial: "emu-1" }), (e) => e.status === 409);
  assert.equal(repo.all[1].status, "new", "відхилений запис не зачеплено");
  await first.done;
  await (await service.start({ id: "b", serial: "emu-1" })).done;
});

test("скасування під час очікування коду зупиняє агента й закриває запис як used", async () => {
  const { repo, bridge, service } = setup({
    scenarios: [[summary("FINISHED", "code screen")]],
    config: { codeTimeoutMs: 5000 },
  });
  const { done } = await service.start({});
  while (repo.all[0].status !== "awaiting_code") await tick();
  await service.cancel("r1");
  await done;
  assert.equal(repo.all[0].status, "used");
  assert.match(repo.all[0].lastError, /Скасовано/);
  assert.ok(bridge.stopped >= 1);
  assert.equal(service.isActive("r1"), false);
});

test("статус попереднього запуску агента (інший started) не вважається завершенням нашого", async () => {
  const calls = [];
  let polls = 0;
  const repo = makeRepo([makeRecord()]);
  const service = createService({
    repo,
    bridge: {
      agentRun: async () => ({ started: 200 }),
      agentStatus: async () => {
        polls += 1;
        // перші два опитування - ще старий завершений запуск, потім наш
        return polls < 3
          ? { running: false, returncode: 0, started: 100, log: [summary("FINISHED", "OLD RUN")] }
          : { running: false, returncode: 0, started: 200, log: [summary("FAILED", "ours")] };
      },
      agentStop: async () => calls.push("stop"),
    },
    mail: { resolveImap: realMail.resolveImap, findCode: async () => null },
    crypto: { decrypt: (s) => s.replace(/^enc:/, "") },
    createAccount: async () => ({ _id: "x" }),
    sleep: tick,
    config: { pollMs: 0, agentTimeoutMs: 5000, codeTimeoutMs: 100 },
  });
  await (await service.start({})).done;
  assert.equal(repo.all[0].status, "failed");
  assert.match(repo.all[0].lastError, /ours/);
  assert.ok(polls >= 3);
});

test("агент впав без підсумку -> failed з кодом завершення", async () => {
  const { repo, service } = setup({ scenarios: [["Traceback (most recent call last):", "RuntimeError: boom"]] });
  await (await service.start({})).done;
  assert.equal(repo.all[0].status, "failed");
  assert.match(repo.all[0].lastError, /без підсумку/);
});

test("parseSummary бере останній підсумок, redact ховає секрети й обрізає довжину", () => {
  assert.deepEqual(parseSummary(["a", summary("MAX_STEPS", "old", 3), "b", summary("FINISHED", "готово", 9)]), { status: "FINISHED", steps: 9, message: "готово" });
  assert.equal(parseSummary(["nothing"]), null);
  assert.equal(redact("pass hunter22 and 123456", ["hunter22", "123456", "", null]), "pass *** and ***");
  assert.equal(redact("x".repeat(900), []).length, 500);
  assert.equal(redact("ab in abc", ["ab"]), "ab in abc", "занадто короткі секрети (<4) не маскуємо, щоб не псувати текст");
});
