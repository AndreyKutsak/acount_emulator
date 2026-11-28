const assert = require("node:assert/strict");
const { test } = require("node:test");
const bigInt = require("big-integer");
const { Api } = require("telegram");

// Відповідь в особисті тим, хто відповів у групі, і вступ у канали за
// посиланнями. База й Telegram замінені заглушками.
const TelegramInboxAction = require("../src/models/TelegramInboxAction");
const telegramService = require("../src/services/telegramService");
const limits = require("../src/services/telegramLimits");
const inbox = require("../src/services/telegramInbox");

const created = [];
let existing = false;
let doneToday = 0;
TelegramInboxAction.create = async (doc) => {
  if (created.some((d) => d.kind === doc.kind && d.dedupeKey === doc.dedupeKey)) {
    throw Object.assign(new Error("dup"), { code: 11000 });
  }
  const row = { _id: `id${created.length}`, attempts: 0, ...doc };
  created.push(row);
  return row;
};
TelegramInboxAction.exists = async () => existing;
TelegramInboxAction.countDocuments = async () => doneToday;

function reset() {
  created.length = 0;
  existing = false;
  doneToday = 0;
}

function doc(fields) {
  return {
    _id: "doc1",
    attempts: 0,
    async save() {
      return this;
    },
    ...fields,
  };
}

const account = {
  _id: "acc1",
  groupReplyDm: {
    enabled: true,
    messages: ["Привіт, {name}! Пиши сюди"],
    delayMinSec: 30,
    delayMaxSec: 60,
    repeatAfterDays: 0,
    maxPerDay: 30,
    skipExistingChats: true,
  },
  autoJoin: {
    enabled: true,
    fromPrivate: true,
    fromGroupReplies: true,
    includeGroups: false,
    maxPerDay: 20,
    gapMinSec: 60,
    gapMaxSec: 120,
    maxLinksPerMessage: 3,
  },
};

const person = { className: "User", id: 42, firstName: "Олена", username: "olena" };

function groupMessage({ repliedOut = true, sender = person, text = "Підписалась, тримай https://t.me/my_channel" } = {}) {
  return {
    id: 900,
    out: false,
    message: text,
    replyTo: { replyToMsgId: 800 },
    peerId: new Api.PeerChannel({ channelId: bigInt(1234) }),
    getReplyMessage: async () => ({ out: repliedOut }),
    getSender: async () => sender,
    getChat: async () => ({ title: "Взаємні підписки" }),
    getInputSender: async () => ({ className: "InputPeerUser", userId: 42 }),
  };
}

test("посилання для вступу: запрошення, канал, пост; без @згадок, ботів і сайтів", () => {
  const links = inbox.linksToJoin(
    "Мій канал t.me/best_channel, пост https://t.me/news_ua/15, закритий https://t.me/+AbCdEfGh12345 " +
      "і ще @someone, t.me/helper_bot, https://example.com, t.me/best_channel",
  );
  assert.deepEqual(
    links.map((l) => l.ref),
    ["https://t.me/best_channel", "https://t.me/news_ua", "https://t.me/+AbCdEfGh12345"],
  );
  assert.equal(inbox.linksToJoin("t.me/aaaa1 t.me/aaaa2 t.me/aaaa3", { max: 2 }).length, 2);
});

test("відповідь на моє повідомлення в групі: черга в особисті і вступ за посиланням", async () => {
  reset();
  const peers = new Map();
  const res = await inbox.handleGroupMessage(account, groupMessage(), { inputPeers: peers });
  assert.equal(res.joins, 1);
  assert.equal(res.dm.kind, "group_dm");
  assert.equal(res.dm.peerId, "42");
  assert.equal(res.dm.chatId, "-1001234");
  assert.equal(res.dm.chatTitle, "Взаємні підписки");
  const wait = res.dm.runAt.getTime() - Date.now();
  assert.ok(wait >= 29000 && wait <= 61000, `пауза ${wait}`);
  assert.ok(peers.has(String(res.dm._id)));
  assert.equal(created.find((d) => d.kind === "join").link, "https://t.me/my_channel");

  // Те саме повідомлення вдруге (після перепідключення) нічого не додає.
  const again = await inbox.handleGroupMessage(account, groupMessage(), {});
  assert.equal(again.dm, null);
  assert.equal(again.joins, 0);
});

test("відповідь не мені, бот або людина, якій уже писали, - без повідомлення", async () => {
  reset();
  assert.equal(await inbox.handleGroupMessage(account, groupMessage({ repliedOut: false })), null);
  assert.equal(
    await inbox.handleGroupMessage(account, groupMessage({ sender: { ...person, bot: true } })),
    null,
  );
  existing = true;
  const res = await inbox.handleGroupMessage(account, groupMessage({ text: "дякую" }));
  assert.equal(res.dm, null);
  assert.equal(created.length, 0);
});

test("посилання в особистих ставить вступ у чергу, лише коли це увімкнено", async () => {
  reset();
  const message = { id: 5, message: "Підпишись https://t.me/+AbCdEfGh12345", getSender: async () => person };
  assert.equal(await inbox.handlePrivateMessage(account, message), 1);
  const off = { ...account, autoJoin: { ...account.autoJoin, fromPrivate: false } };
  assert.equal(await inbox.handlePrivateMessage(off, { ...message, id: 6, message: "t.me/other_chan" }), 0);
});

test("повідомлення в особисті: друкує і надсилає текст з ім'ям", async () => {
  reset();
  const sent = [];
  const origCheck = limits.check;
  const origRecord = limits.record;
  limits.check = async () => null;
  limits.record = async () => {};
  try {
    const client = { getMessages: async () => [] };
    const d = doc({ kind: "group_dm", peerId: "42", peerName: "Олена Коваль", chatId: "-1001234", messageId: 900 });
    const peers = new Map([["doc1", { userId: 42 }]]);
    await inbox.sendGroupDm(account, client, d, {
      inputPeers: peers,
      say: async (c, peer, text) => sent.push(text),
    });
    assert.equal(d.status, "done");
    assert.deepEqual(sent, ["Привіт, Олена! Пиши сюди"]);

    // Уже є листування з людиною - не пише.
    const d2 = doc({ kind: "group_dm", peerId: "43", peerName: "Іван" });
    await inbox.sendGroupDm(account, { getMessages: async () => [{ id: 1 }] }, d2, {
      inputPeers: new Map([["doc1", {}]]),
      say: async () => assert.fail("не мало надсилати"),
    });
    assert.equal(d2.status, "skipped");
  } finally {
    limits.check = origCheck;
    limits.record = origRecord;
  }
});

test("повідомлення чекає, поки мине ліміт, якщо це недовго", async () => {
  reset();
  const origCheck = limits.check;
  const retryAt = new Date(Date.now() + 10 * 60 * 1000);
  limits.check = async () => ({ reason: "Повідомлень за годину", retryAt });
  try {
    const d = doc({ kind: "group_dm", peerId: "42", peerName: "Олена" });
    await inbox.sendGroupDm(account, { getMessages: async () => [] }, d, {
      inputPeers: new Map([["doc1", {}]]),
      say: async () => assert.fail("не мало надсилати"),
    });
    assert.equal(d.status, "pending");
    assert.ok(d.runAt >= retryAt);
  } finally {
    limits.check = origCheck;
  }
});

test("вступ: канал, денний ліміт, не канал і FLOOD_WAIT", async () => {
  reset();
  const orig = telegramService.joinChat;
  try {
    let options = null;
    telegramService.joinChat = async (acc, ref, opts) => {
      options = opts;
      return { status: "joined", chat: { id: "-100777", title: "Мій канал" } };
    };
    const d = doc({ kind: "join", link: "https://t.me/my_channel" });
    await inbox.runJoin(account, d);
    assert.equal(d.status, "done");
    assert.equal(d.chatTitle, "Мій канал");
    assert.equal(options.channelsOnly, true);

    doneToday = 20;
    const later = doc({ kind: "join", link: "https://t.me/x_channel" });
    await inbox.runJoin(account, later);
    assert.equal(later.status, "pending");
    assert.ok(later.runAt > new Date());
    doneToday = 0;

    telegramService.joinChat = async () => {
      throw Object.assign(new Error("Це група, а не канал"), { status: 400 });
    };
    const group = doc({ kind: "join", link: "https://t.me/some_group" });
    await inbox.runJoin(account, group);
    assert.equal(group.status, "skipped");

    telegramService.joinChat = async () => {
      throw Object.assign(new Error("A wait of 300 seconds"), { errorMessage: "FLOOD_WAIT", seconds: 300 });
    };
    const flood = doc({ kind: "join", link: "https://t.me/third_chan" });
    await inbox.runJoin(account, flood);
    assert.equal(flood.status, "pending");
    assert.ok(flood.runAt.getTime() >= Date.now() + 300 * 1000);
  } finally {
    telegramService.joinChat = orig;
  }
});

test("посилання в тексті позначаються як посилання, щоб були клікабельні", () => {
  const msg = telegramService.textMessage("Привет 👋 подписка взаимно https://przt7k.s.gy/opportunities, site.com і @my_chan");
  assert.equal(msg.parseMode, false);
  const marked = msg.formattingEntities.map((e) => [e.className, msg.message.substr(e.offset, e.length)]);
  assert.deepEqual(marked, [
    ["MessageEntityUrl", "https://przt7k.s.gy/opportunities"],
    ["MessageEntityUrl", "site.com"],
    ["MessageEntityMention", "@my_chan"],
  ]);
});

test("уже підписані: замість звичайної відповіді - «Уже подписана», без повторного вступу", async () => {
  reset();
  const origFind = TelegramInboxAction.findOne;
  const origMember = telegramService.chatMembership;
  const acc = { ...account, autoJoin: { ...account.autoJoin, alreadyText: "Уже подписана" } };
  const since = new Date("2026-11-26T12:00:00Z");
  let queued = null;
  TelegramInboxAction.findOne = async () => queued;
  try {
    // Акаунт уже в каналі (Telegram так каже), вступ із черги закривається як «уже там».
    telegramService.chatMembership = async () => true;
    queued = doc({ status: "pending" });
    assert.deepEqual(await inbox.alreadySubscribedReply(acc, "Вз https://t.me/my_channel", since), ["Уже подписана"]);
    assert.equal(queued.status, "already");

    // Вступили саме через це повідомлення - це не «уже», а звичайна відповідь.
    queued = doc({ status: "done", doneAt: new Date(since.getTime() + 30000) });
    assert.equal(await inbox.alreadySubscribedReply(acc, "Вз https://t.me/my_channel", since), null);

    // Вступили раніше, через чуже посилання - «уже».
    queued = doc({ status: "done", doneAt: new Date(since.getTime() - 3600000) });
    assert.deepEqual(await inbox.alreadySubscribedReply(acc, "Вз https://t.me/my_channel", since), ["Уже подписана"]);

    // Один канал новий - звичайна відповідь.
    queued = null;
    telegramService.chatMembership = async (a, ref) => ref.endsWith("old_channel");
    assert.equal(await inbox.alreadySubscribedReply(acc, "t.me/old_channel t.me/new_channel", since), null);

    // Без посилань або з порожнім текстом - звичайна відповідь.
    assert.equal(await inbox.alreadySubscribedReply(acc, "привіт", since), null);
    const noText = { ...acc, autoJoin: { ...acc.autoJoin, alreadyText: "" } };
    telegramService.chatMembership = async () => true;
    assert.equal(await inbox.alreadySubscribedReply(noText, "t.me/old_channel", since), null);
  } finally {
    TelegramInboxAction.findOne = origFind;
    telegramService.chatMembership = origMember;
  }
});

test("відповідь у групі з посиланням на канал, де акаунт уже є: пише «Уже подписана»", async () => {
  reset();
  const origFind = TelegramInboxAction.findOne;
  const origMember = telegramService.chatMembership;
  const origCheck = limits.check;
  const origRecord = limits.record;
  TelegramInboxAction.findOne = async () => null;
  telegramService.chatMembership = async () => true;
  limits.check = async () => null;
  limits.record = async () => {};
  try {
    const acc = { ...account, autoJoin: { ...account.autoJoin, alreadyText: "Уже подписана" } };
    const sent = [];
    const d = doc({ kind: "group_dm", peerId: "42", peerName: "Олена", incomingText: "Вз t.me/my_channel", createdAt: new Date() });
    await inbox.sendGroupDm(acc, { getMessages: async () => [] }, d, {
      inputPeers: new Map([["doc1", {}]]),
      say: async (c, p, text) => sent.push(text),
    });
    assert.deepEqual(sent, ["Уже подписана"]);
    assert.equal(d.status, "done");
  } finally {
    TelegramInboxAction.findOne = origFind;
    telegramService.chatMembership = origMember;
    limits.check = origCheck;
    limits.record = origRecord;
  }
});

test("відписка: через задані дні виходить лише з каналів, куди вступив сам", async () => {
  reset();
  const orig = telegramService.leaveChat;
  const origFindOne = TelegramInboxAction.findOne;
  try {
    // Налаштування за замовчуванням: 2 дні.
    const TelegramAccount = require("../src/models/TelegramAccount");
    assert.equal(new TelegramAccount({ name: "x" }).autoJoin.leaveAfterDays, 2);

    const days2 = { ...account, groupReplyDm: { enabled: false }, autoJoin: { ...account.autoJoin, leaveAfterDays: 2 } };
    const joined = new Date("2026-11-01T10:00:00Z");
    assert.equal(
      inbox.leaveAtOf({ status: "done", doneAt: joined }, 2).toISOString(),
      "2026-11-03T10:00:00.000Z",
    );
    assert.equal(inbox.leaveAtOf({ status: "already", doneAt: joined }, 2), null);
    assert.equal(inbox.leaveAtOf({ status: "done", doneAt: joined, leaveStatus: "left" }, 2), null);
    assert.equal(inbox.leaveAtOf({ status: "done", doneAt: joined }, 0), null);

    // Запит черги: лише власні вступи, старші за 2 дні, ще не покинуті.
    const queries = [];
    TelegramInboxAction.findOne = (q) => {
      queries.push(q);
      return { sort: async () => null };
    };
    const now = new Date("2026-11-10T12:00:00Z");
    await inbox.dueActions(days2, now);
    const leaveQ = queries.find((q) => q.leaveStatus);
    assert.deepEqual(leaveQ.status, { $in: ["done", "requested"] });
    assert.equal(leaveQ.doneAt.$lte.toISOString(), "2026-11-08T12:00:00.000Z");
    queries.length = 0;
    await inbox.dueActions({ ...days2, autoJoin: { ...days2.autoJoin, leaveAfterDays: 0 } }, now);
    assert.ok(!queries.some((q) => q.leaveStatus));

    let args = null;
    telegramService.leaveChat = async (acc, a) => {
      args = a;
      return { status: "left" };
    };
    const d = doc({ kind: "join", status: "done", chatId: "-100777", link: "https://t.me/my_channel" });
    await inbox.runLeave(days2, d);
    assert.equal(d.leaveStatus, "left");
    assert.ok(d.leftAt);
    assert.equal(args.chatId, "-100777");

    telegramService.leaveChat = async () => ({ status: "not_member" });
    const gone = doc({ kind: "join", status: "done", link: "https://t.me/gone" });
    await inbox.runLeave(days2, gone);
    assert.equal(gone.leaveStatus, "not_member");

    telegramService.leaveChat = async () => {
      throw Object.assign(new Error("A wait of 60 seconds"), { errorMessage: "FLOOD_WAIT", seconds: 60 });
    };
    const flood = doc({ kind: "join", status: "done", link: "https://t.me/flood" });
    await inbox.runLeave(days2, flood);
    assert.ok(!flood.leaveStatus);
    assert.ok(flood.leaveRetryAt.getTime() >= Date.now() + 60 * 1000);

    telegramService.leaveChat = async () => {
      throw Object.assign(new Error("boom"), { errorMessage: "CHAT_ADMIN_REQUIRED" });
    };
    const bad = doc({ kind: "join", status: "done", link: "https://t.me/bad" });
    await inbox.runLeave(days2, bad);
    assert.equal(bad.leaveStatus, "failed");
  } finally {
    telegramService.leaveChat = orig;
    TelegramInboxAction.findOne = origFindOne;
  }
});
