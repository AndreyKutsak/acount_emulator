const assert = require("node:assert/strict");
const { test } = require("node:test");

// Контролер із заглушками замість бази й Telegram: перевіряється лише, як
// створюються розсилки для кількох чатів одним запитом.
const TelegramAccount = require("../src/models/TelegramAccount");
const TelegramBroadcastTask = require("../src/models/TelegramBroadcastTask");
const telegramService = require("../src/services/telegramService");
const broadcast = require("../src/services/telegramBroadcast");

const account = { _id: "507f1f77bcf86cd799439011", authStatus: "authorized" };
const chats = [
  { id: "-1001", title: "Робота Вінниця", username: "vin_jobs", type: "supergroup", canWrite: true, writeBlock: "" },
  { id: "-1002", title: "Новини", username: "news", type: "channel", canWrite: false, writeBlock: "у каналі публікують лише адміністратори" },
  { id: "-1003", title: "Підробіток", username: "", type: "group", canWrite: true, writeBlock: "" },
  { id: "-1004", title: "Вже з розсилкою", username: "", type: "supergroup", canWrite: true, writeBlock: "" },
];
const saved = [];
let listCalls = 0;

TelegramAccount.findById = async () => account;
TelegramBroadcastTask.distinct = async () => ["-1004"];
TelegramBroadcastTask.prototype.save = async function save() {
  saved.push(this);
  return this;
};
telegramService.listChats = async () => {
  listCalls += 1;
  return chats;
};
telegramService.getChat = async (acc, id) => {
  const chat = chats.find((c) => c.id === id);
  if (chat) return chat;
  throw Object.assign(new Error("not found"), { errorMessage: "CHANNEL_INVALID", id });
};
telegramService.inspectLinks = async () => ({});
broadcast.sentToday = async () => 0;

const controller = require("../src/controllers/telegramBroadcastController");

function call(body) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(data) {
        resolve({ status: this.statusCode, data });
      },
    };
    controller.createTask({ params: { id: account._id }, body }, res, reject);
  });
}

const settings = {
  linkPolicy: "telegram",
  messages: ["Вакансія, деталі https://t.me/+AbCdEfGh12345"],
  schedule: {
    timezone: "Europe/Kyiv",
    days: [1, 2, 3, 4, 5],
    activeFrom: "09:00",
    activeTo: "20:00",
    intervalMinutes: 120,
    jitterMinutes: 10,
    maxPerDay: 2,
  },
};

test("кілька чатів: кожен отримує свою розсилку, недоступні пропускаються з причиною", async () => {
  saved.length = 0;
  const { status, data } = await call({ ...settings, chatIds: ["-1001", "-1002", "-1003", "-1004", "-1999"] });
  assert.equal(status, 201);
  assert.deepEqual(data.created.map((t) => t.chatId), ["-1001", "-1003"]);
  assert.equal(listCalls, 1, "список чатів береться з Telegram один раз");
  const reasons = Object.fromEntries(data.skipped.map((s) => [s.chatId, s.reason]));
  assert.match(reasons["-1002"], /не може писати/);
  assert.match(reasons["-1004"], /уже є/);
  assert.match(reasons["-1999"], /чат не знайдено/);
  for (const task of saved) {
    assert.deepEqual([...task.messages], settings.messages);
    assert.equal(task.linkPolicy, "telegram");
    assert.equal(task.schedule.intervalMinutes, 120);
    assert.ok(task.nextRunAt instanceof Date);
  }
});

test("сторонній сайт у чатах «лише Telegram-групи» не створює жодної розсилки", async () => {
  saved.length = 0;
  const { status, data } = await call({ ...settings, messages: ["Деталі на work.ua"], chatIds: ["-1001", "-1003"] });
  assert.equal(status, 400);
  assert.match(data.message, /work\.ua/);
  assert.equal(saved.length, 0);
});

test("інтервал менше години: 10 хв зберігаються, завеликий зсув зменшується", async () => {
  saved.length = 0;
  const schedule = { ...settings.schedule, intervalMinutes: 10, jitterMinutes: 15, maxPerDay: 40 };
  const { status } = await call({ ...settings, schedule, chatIds: ["-1001"] });
  assert.equal(status, 201);
  assert.equal(saved[0].schedule.intervalMinutes, 10);
  assert.equal(saved[0].schedule.jitterMinutes, 5);
});

test("інтервал менше 5 хв - помилка", async () => {
  saved.length = 0;
  const schedule = { ...settings.schedule, intervalMinutes: 3 };
  const { status, data } = await call({ ...settings, schedule, chatIds: ["-1001"] });
  assert.equal(status, 400);
  assert.match(data.message, /Інтервал/);
  assert.equal(saved.length, 0);
});

test("усі обрані чати недоступні - помилка з переліком причин", async () => {
  const { status, data } = await call({ ...settings, chatIds: ["-1002", "-1004"] });
  assert.equal(status, 409);
  assert.match(data.message, /Жодної розсилки не створено/);
  assert.equal(data.skipped.length, 2);
});
