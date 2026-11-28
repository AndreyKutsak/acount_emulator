const assert = require("node:assert/strict");
const { test } = require("node:test");
const broadcast = require("../src/services/telegramBroadcast");

const fitWindow = broadcast._fitWindow;
const computeNextRun = broadcast._computeNextRun;
const pickMessage = broadcast._pickMessage;

// Київ узимку UTC+2. 26.11.2026 - четвер.
const kyiv = (day, h, m = 0) => new Date(Date.UTC(2026, 10, day, h - 2, m));
const schedule = (patch = {}) => ({
  timezone: "Europe/Kyiv",
  days: [0, 1, 2, 3, 4, 5, 6],
  activeFrom: "09:00",
  activeTo: "21:00",
  intervalMinutes: 180,
  jitterMinutes: 0,
  maxPerDay: 3,
  ...patch,
});
const zero = () => 0;
const half = () => 0.5;

test("у робочий час лишається як є, до початку - переноситься на 09:00", () => {
  assert.deepEqual(fitWindow(schedule(), kyiv(26, 12)), kyiv(26, 12));
  assert.deepEqual(fitWindow(schedule(), kyiv(26, 6), zero), kyiv(26, 9));
});

test("після кінця робочого дня - на ранок наступного", () => {
  assert.deepEqual(fitWindow(schedule(), kyiv(26, 22), zero), kyiv(27, 9));
});

test("пропускає вихідні дні розкладу", () => {
  // Лише понеділок..п'ятниця: з вечора п'ятниці 27.11 - на понеділок 30.11.
  const weekdays = schedule({ days: [1, 2, 3, 4, 5] });
  assert.deepEqual(fitWindow(weekdays, kyiv(27, 21, 30), zero), kyiv(30, 9));
});

test("наступне надсилання через інтервал, з розкидом у межах jitter", () => {
  assert.deepEqual(computeNextRun(schedule(), kyiv(26, 10), 1, half), kyiv(26, 13));
  const jittered = schedule({ jitterMinutes: 20 });
  // rand=0 -> мінус весь jitter, rand~1 -> плюс увесь.
  assert.deepEqual(computeNextRun(jittered, kyiv(26, 10), 1, zero), kyiv(26, 12, 40));
  assert.deepEqual(computeNextRun(jittered, kyiv(26, 10), 1, () => 0.999999), kyiv(26, 13, 20));
});

test("інтервал 15 хв: наступне через 15 хв ± зсув", () => {
  const short = schedule({ intervalMinutes: 15, jitterMinutes: 5, maxPerDay: 40 });
  assert.deepEqual(computeNextRun(short, kyiv(26, 10), 3, half), kyiv(26, 10, 15));
  assert.deepEqual(computeNextRun(short, kyiv(26, 10), 3, zero), kyiv(26, 10, 10));
});

test("інтервал, що виходить за робочий день, переноситься на ранок", () => {
  assert.deepEqual(computeNextRun(schedule(), kyiv(26, 19), 1, half), kyiv(27, 9, 0));
});

test("денний ліміт вичерпано - наступне лише завтра", () => {
  const next = computeNextRun(schedule({ intervalMinutes: 30 }), kyiv(26, 10), 3, half);
  assert.deepEqual(next, kyiv(27, 9));
});

test("варіанти тексту чергуються, той самий двічі поспіль не йде", () => {
  const task = { messages: ["Перший", "Другий", "  ", "Третій"], lastMessageIndex: 0 };
  for (let i = 0; i < 20; i += 1) {
    const picked = pickMessage(task);
    assert.notEqual(picked.index, 0);
    assert.ok(["Другий", "Третій"].includes(picked.text));
  }
  assert.equal(pickMessage({ messages: ["Єдиний"], lastMessageIndex: 0 }).text, "Єдиний");
  assert.equal(pickMessage({ messages: [" "], lastMessageIndex: -1 }), null);
});
