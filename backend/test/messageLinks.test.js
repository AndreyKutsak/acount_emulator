const assert = require("node:assert/strict");
const { test } = require("node:test");
const { extractLinks, classifyLink, validateText, resolveKey } = require("../src/services/messageLinks");

const kinds = (text) => extractLinks(text).map((l) => [l.raw, l.kind]);

test("розпізнає Telegram-посилання різних видів", () => {
  assert.equal(classifyLink("https://t.me/+AbCdEfGh12345").kind, "tg_invite");
  assert.equal(classifyLink("t.me/joinchat/AbCdEfGh12345").kind, "tg_invite");
  assert.equal(classifyLink("tg://join?invite=AbCdEfGh12345").kind, "tg_invite");
  assert.equal(classifyLink("t.me/vinnytsia_jobs").kind, "tg_public");
  assert.equal(classifyLink("telegram.me/vinnytsia_jobs").username, "vinnytsia_jobs");
  assert.equal(classifyLink("@vinnytsia_jobs").kind, "tg_public");
  assert.equal(classifyLink("tg://resolve?domain=durov").username, "durov");
  assert.equal(classifyLink("https://t.me/s/kyivjobs").username, "kyivjobs");
  assert.equal(classifyLink("t.me/kyivjobs/123").kind, "tg_post");
  assert.equal(classifyLink("t.me/c/1234567/89").kind, "tg_post");
  assert.equal(classifyLink("t.me/addstickers/Cats").kind, "tg_other");
  // t.me/+номер - чат із людиною за телефоном, а не запрошення.
  assert.equal(classifyLink("t.me/+380501234567").kind, "tg_other");
});

test("сторонні сайти: зі схемою, з www і без них", () => {
  assert.equal(classifyLink("https://work.ua/jobs/1").kind, "external");
  assert.equal(classifyLink("www.olx.ua").host, "olx.ua");
  assert.equal(classifyLink("example.com.ua/vacancy").host, "example.com.ua");
  assert.equal(classifyLink("https://telegram.org").kind, "external");
});

test("зламані посилання - помилка за будь-якої примітки", () => {
  for (const policy of ["telegram", "any"]) {
    assert.equal(validateText("t.me/ab", policy).ok, false);
    assert.equal(validateText("t.me/joinchat/short", policy).ok, false);
    assert.equal(validateText("Тут t.me/ і все", policy).ok, false);
    assert.equal(validateText("https://exa_mple.com", policy).ok, false);
  }
});

test("пошта, звичайний текст і ціни не вважаються посиланнями", () => {
  assert.deepEqual(kinds("Пишіть на hr@gmail.com, оплата 15000 грн. Графік 5/2."), []);
  assert.deepEqual(kinds("Без посилань: до т.д. і файл звіт.docx"), []);
});

test("розділові знаки в кінці і spintax не потрапляють у посилання", () => {
  assert.deepEqual(kinds("Деталі: https://work.ua/jobs/1)."), [["https://work.ua/jobs/1", "external"]]);
  assert.deepEqual(kinds("{t.me/vinnytsia_jobs|www.olx.ua}!"), [
    ["t.me/vinnytsia_jobs", "tg_public"],
    ["www.olx.ua", "external"],
  ]);
});

test("примітка «лише Telegram-групи» не пропускає сторонній сайт", () => {
  const text = "Група https://t.me/+AbCdEfGh12345 і сайт work.ua";
  const strict = validateText(text, "telegram");
  assert.equal(strict.ok, false);
  assert.equal(strict.errors.length, 1);
  assert.match(strict.errors[0], /^work\.ua: Сторонній сайт/);
  assert.equal(validateText(text, "any").ok, true);
});

test("бот, пост і службове посилання - попередження, а не заборона", () => {
  const r = validateText("@jobs_helper_bot t.me/kyivjobs/5 t.me/addlist/abc", "telegram");
  assert.equal(r.ok, true);
  assert.equal(r.warnings.length, 3);
});

test("відповідь Telegram уточнює вердикт", () => {
  const text = "Заходьте t.me/vinnytsia_jobs";
  const [link] = extractLinks(text);
  const key = resolveKey(link);
  const as = (info, policy = "telegram") => validateText(text, policy, { [key]: info });

  const group = as({ type: "supergroup", title: "Робота Вінниця", membersCount: 1200 });
  assert.equal(group.ok, true);
  assert.match(group.links[0].label, /Telegram-група «Робота Вінниця», учасників: 1200/);

  assert.equal(as({ type: "user", title: "Олена" }).ok, false);
  assert.equal(as({ type: "user", title: "Олена" }, "any").ok, true);
  assert.equal(as({ type: "missing" }, "any").ok, false);
  assert.equal(as({ type: "channel", title: "Новини" }).warnings.length, 1);
  assert.equal(as({ type: "unknown", error: "FLOOD" }).ok, true);
});
