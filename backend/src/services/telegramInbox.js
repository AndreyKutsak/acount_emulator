// What the account does by itself in answer to incoming messages, besides the
// keyword auto-replies of telegramAutoReply.js:
//
//   1. Someone replies to the account's message in a group -> after a pause the
//      account writes to that person in private (account.groupReplyDm).
//   2. Someone sends a link to a Telegram channel (in private or in such a reply)
//      -> the account joins the channel (account.autoJoin), and leaves it
//      autoJoin.leaveAfterDays later (2 by default; 0 = stays).
//
// Both are queued in TelegramInboxAction (status "pending", runAt) and carried
// out by the account's worker one by one: private messages after their pause,
// joins with a pause between two joins and a daily cap. Everything still goes
// through the account's activity limits (telegramLimits.js).

const { Api } = require("telegram");
const utils = require("telegram/Utils");
const bigInt = require("big-integer");
const TelegramInboxAction = require("../models/TelegramInboxAction");
const telegramService = require("./telegramService");
const messageLinks = require("./messageLinks");
const matcher = require("./autoReplyMatcher");
const limits = require("./telegramLimits");

const DAY = 24 * 3600 * 1000;
// A join refused by a limit is retried at most this many times.
const MAX_ATTEMPTS = 6;
// A private message waits for a limit to clear for at most this long.
const DM_MAX_WAIT_MS = 3 * 3600 * 1000;
const SERVICE_USER_ID = "777000";

function randomMs(minSec, maxSec) {
  const lo = Math.min(minSec, maxSec);
  const hi = Math.max(minSec, maxSec);
  return Math.round((lo + Math.random() * (hi - lo)) * 1000);
}

function startOfToday(now = new Date()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

function displayName(user) {
  if (!user) return "";
  return utils.getDisplayName(user) || [user.firstName, user.lastName].filter(Boolean).join(" ") || "";
}

// A real person: no bots, no deleted accounts, no Telegram service accounts.
function isPerson(user) {
  return Boolean(
    user &&
      user.className === "User" &&
      !user.bot &&
      !user.self &&
      !user.deleted &&
      !user.support &&
      String(user.id) !== SERVICE_USER_ID,
  );
}

// Links in a text the account may join: invite links, t.me/name and t.me/name/123
// (the channel of a post). Bare @mentions are left out: they are mostly people,
// and every lookup of a name costs a request Telegram limits. Bots (…bot) too.
// -> [{ key, ref, raw }], at most `max`, without repeats.
function linksToJoin(text, { max = 3 } = {}) {
  const out = [];
  const seen = new Set();
  for (const link of messageLinks.extractLinks(text)) {
    let ref = null;
    if (link.kind === "tg_invite") ref = `https://t.me/+${link.hash}`;
    else if (
      (link.kind === "tg_public" || link.kind === "tg_post") &&
      link.username &&
      !link.mention &&
      !link.looksLikeBot
    ) {
      ref = `https://t.me/${link.username}`;
    }
    const key = ref && messageLinks.resolveKey(link);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, ref, raw: link.raw });
    if (out.length >= max) break;
  }
  return out;
}

async function insert(doc) {
  try {
    return await TelegramInboxAction.create(doc);
  } catch (err) {
    if (err.code === 11000) return null; // this trigger is already queued
    throw err;
  }
}

// Queues joins for the links of a message. A link queued once (by anyone) is
// never queued again. -> number queued.
async function queueJoins(account, text, ctx) {
  const settings = account.autoJoin || {};
  if (!settings.enabled) return 0;
  if (ctx.source === "private" && !settings.fromPrivate) return 0;
  if (ctx.source === "group_reply" && !settings.fromGroupReplies) return 0;
  let queued = 0;
  for (const link of linksToJoin(text, { max: settings.maxLinksPerMessage || 3 })) {
    const doc = await insert({
      account: account._id,
      kind: "join",
      source: ctx.source,
      dedupeKey: link.key,
      link: link.ref,
      messageId: ctx.messageId ?? null,
      peerId: ctx.peerId || "",
      peerName: ctx.peerName || "",
      peerUsername: ctx.peerUsername || "",
      incomingText: String(text || "").slice(0, 1000),
      status: "pending",
      runAt: new Date(),
    });
    if (doc) queued += 1;
  }
  return queued;
}

// Was the account already in every channel the text links to, before the
// message came (`since`)? A join this app made because of the message itself
// does not count. -> { links, member } (member: true only when links > 0 and the
// account was in all of them).
async function subscriptionState(account, text, since = new Date()) {
  const links = linksToJoin(text, { max: account.autoJoin?.maxLinksPerMessage || 3 });
  if (!links.length) return { links: 0, member: false };
  for (const link of links) {
    const queued = await TelegramInboxAction.findOne({
      account: account._id,
      kind: "join",
      dedupeKey: link.key,
    });
    if (queued?.status === "already") continue;
    // Joined here and not left since (a left channel is checked live below).
    if (queued && ["done", "requested"].includes(queued.status) && !queued.leaveStatus) {
      if (queued.doneAt && queued.doneAt < since) continue;
      return { links: links.length, member: false };
    }
    let member = null;
    try {
      member = await telegramService.chatMembership(account, link.ref);
    } catch {
      member = null;
    }
    if (member !== true) return { links: links.length, member: false };
    // Already in: the queued join is not needed.
    if (queued?.status === "pending") {
      await finish(queued, "already", "Акаунт уже був у цьому каналі");
    }
  }
  return { links: links.length, member: true };
}

// Answer for a message whose links all lead to channels the account is already
// in: account.autoJoin.alreadyText as reply parts, or null to answer as usual.
async function alreadySubscribedReply(account, text, since) {
  const reply = String(account.autoJoin?.alreadyText || "").trim();
  if (!account.autoJoin?.enabled || !reply) return null;
  const state = await subscriptionState(account, text, since);
  return state.member ? matcher.renderReply({ replies: [reply] }) : null;
}

// Already written to this person (or about to be) within repeatAfterDays.
async function alreadyWritten(account, peerId, excludeId = null, now = new Date()) {
  const days = account.groupReplyDm?.repeatAfterDays || 0;
  const filter = {
    account: account._id,
    kind: "group_dm",
    peerId,
    status: { $in: ["pending", "done"] },
  };
  if (excludeId) filter._id = { $ne: excludeId };
  if (days > 0) filter.createdAt = { $gte: new Date(now.getTime() - days * DAY) };
  return Boolean(await TelegramInboxAction.exists(filter));
}

// A message in a group arrived. When it is a reply to the account's own message,
// queues the private message to its author and joins for its links.
// -> { dm: doc|null, joins: n } or null when it is not such a reply.
async function handleGroupMessage(account, message, { inputPeers } = {}) {
  if (!message || message.out || !message.replyTo) return null;
  const replied = await message.getReplyMessage();
  if (!replied || !replied.out) return null;
  const sender = await message.getSender();
  if (!isPerson(sender)) return null;

  const chat = await message.getChat();
  const chatId = String(utils.getPeerId(message.peerId));
  const ctx = {
    source: "group_reply",
    messageId: message.id,
    peerId: String(sender.id),
    peerName: displayName(sender),
    peerUsername: sender.username || "",
  };
  const joins = await queueJoins(account, message.message, ctx);

  let dm = null;
  const settings = account.groupReplyDm || {};
  if (settings.enabled && !(await alreadyWritten(account, ctx.peerId))) {
    dm = await insert({
      account: account._id,
      kind: "group_dm",
      ...ctx,
      dedupeKey: `${chatId}:${message.id}`,
      chatId,
      chatTitle: chat?.title || "",
      incomingText: String(message.message || "").slice(0, 1000),
      status: "pending",
      runAt: new Date(Date.now() + randomMs(settings.delayMinSec, settings.delayMaxSec)),
    });
    if (dm && inputPeers) {
      const peer = await message.getInputSender().catch(() => null);
      const chatPeer = peer ? null : await message.getInputChat().catch(() => null);
      const fromMessage =
        chatPeer &&
        new Api.InputPeerUserFromMessage({ peer: chatPeer, msgId: message.id, userId: bigInt(sender.id) });
      if (peer || fromMessage) inputPeers.set(String(dm._id), peer || fromMessage);
    }
  }
  return { dm, joins };
}

// A private message arrived: joins for its links.
async function handlePrivateMessage(account, message) {
  const settings = account.autoJoin || {};
  if (!settings.enabled || !settings.fromPrivate || !message?.message) return 0;
  if (!linksToJoin(message.message, { max: 1 }).length) return 0;
  const sender = await message.getSender();
  if (!isPerson(sender)) return 0;
  return queueJoins(account, message.message, {
    source: "private",
    messageId: message.id,
    peerId: String(sender.id),
    peerName: displayName(sender),
    peerUsername: sender.username || "",
  });
}

async function finish(doc, status, reason = "", extra = {}) {
  Object.assign(doc, { status, reason, ...extra });
  if (status !== "pending") doc.doneAt = new Date();
  await doc.save();
  return doc;
}

// The person to write to: from the worker's memory, else found again through the
// original message (a StringSession forgets entities between restarts).
async function inputPeerFor(client, doc, inputPeers) {
  const cached = inputPeers?.get(String(doc._id));
  if (cached) return cached;
  if (doc.peerUsername) {
    const byName = await client.getInputEntity(doc.peerUsername).catch(() => null);
    if (byName) return byName;
  }
  const byId = await client.getInputEntity(bigInt(doc.peerId)).catch(() => null);
  if (byId) return byId;
  // "The author of message N in that group": Telegram accepts it for people the
  // account has only seen in a group (min users), which have no usable id+hash.
  if (!doc.chatId || !doc.messageId) return null;
  const chat = await telegramService.resolvePeer(client, doc.chatId).catch(() => null);
  if (!chat) return null;
  return new Api.InputPeerUserFromMessage({
    peer: chat,
    msgId: doc.messageId,
    userId: bigInt(doc.peerId),
  });
}

// GramJS helpers (getMessages, sendMessage) cannot handle "the author of message
// N in a group": the full user (with its own access hash) is asked from Telegram
// through it, and its ordinary InputPeerUser is used instead.
async function usablePeer(client, peer) {
  if (peer?.className !== "InputPeerUserFromMessage") return peer;
  const users = await client.invoke(
    new Api.users.GetUsers({
      id: [new Api.InputUserFromMessage({ peer: peer.peer, msgId: peer.msgId, userId: peer.userId })],
    }),
  );
  const user = users?.[0];
  return user && user.className === "User" && !user.min ? utils.getInputPeer(user) : null;
}

// Writes the queued private message. `say(client, peer, text)` types and sends.
async function sendGroupDm(account, client, doc, { inputPeers, say }) {
  const settings = account.groupReplyDm || {};
  if (!settings.enabled) return finish(doc, "skipped", "Відповідь в особисті вимкнено");
  if (await alreadyWritten(account, doc.peerId, doc._id)) {
    return finish(doc, "skipped", "Цій людині вже писали");
  }
  const today = await TelegramInboxAction.countDocuments({
    account: account._id,
    kind: "group_dm",
    status: "done",
    doneAt: { $gte: startOfToday() },
  });
  if (today >= settings.maxPerDay) {
    return finish(doc, "skipped", `Денний ліміт повідомлень в особисті (${settings.maxPerDay})`);
  }
  const firstName = String(doc.peerName || "").split(/\s+/)[0] || "";
  const already = await alreadySubscribedReply(account, doc.incomingText, doc.createdAt);
  const parts = already || matcher.renderReply({ replies: settings.messages || [] }, { firstName });
  if (!parts.length) return finish(doc, "skipped", "Не задано текст повідомлення");

  const peer = await usablePeer(client, await inputPeerFor(client, doc, inputPeers)).catch(() => null);
  if (!peer) return finish(doc, "failed", "Не вдалося знайти цю людину в Telegram");
  if (settings.skipExistingChats) {
    const history = await client.getMessages(peer, { limit: 1 });
    if (history.length) return finish(doc, "skipped", "З цією людиною вже є особисте листування");
  }

  const op = { kind: "dm", chatId: doc.peerId, texts: parts };
  const blocked = await limits.check(account, op);
  if (blocked) {
    const wait = blocked.retryAt ? blocked.retryAt.getTime() - Date.now() : Infinity;
    if (wait <= DM_MAX_WAIT_MS && doc.attempts < MAX_ATTEMPTS) {
      doc.attempts += 1;
      return finish(doc, "pending", `Чекає: ${blocked.reason}`, {
        runAt: new Date(blocked.retryAt.getTime() + randomMs(5, 60)),
      });
    }
    return finish(doc, "skipped", `Ліміт активності: ${blocked.reason}`);
  }

  try {
    for (let i = 0; i < parts.length; i += 1) {
      await say(client, peer, parts[i], i);
      await limits.record(account, { ...op, texts: [parts[i]] });
    }
  } catch (err) {
    const reason = await limits.handleError(account, err, op);
    return finish(doc, "failed", reason || err.errorMessage || err.message, {
      text: parts.join("\n---\n"),
    });
  }
  inputPeers?.delete(String(doc._id));
  return finish(doc, "done", "", { text: parts.join("\n---\n") });
}

// Joins one queued channel. -> the doc, with status and, if postponed, runAt.
async function runJoin(account, doc) {
  const settings = account.autoJoin || {};
  const today = await TelegramInboxAction.countDocuments({
    account: account._id,
    kind: "join",
    status: { $in: ["done", "requested"] },
    doneAt: { $gte: startOfToday() },
  });
  if (today >= settings.maxPerDay) {
    const tomorrow = new Date(startOfToday().getTime() + DAY + randomMs(5 * 60, 60 * 60));
    return finish(doc, "pending", `Денний ліміт вступів (${settings.maxPerDay}), далі завтра`, {
      runAt: tomorrow,
    });
  }
  doc.attempts += 1;
  try {
    const result = await telegramService.joinChat(account, doc.link, {
      source: "auto",
      channelsOnly: !settings.includeGroups,
    });
    const status = { joined: "done", requested: "requested", already: "already" }[result.status] || "done";
    return finish(doc, status, status === "requested" ? "Надіслано заявку на вступ" : "", {
      chatId: result.chat?.id || "",
      chatTitle: result.chat?.title || "",
    });
  } catch (err) {
    const floodSec = /^FLOOD_WAIT/.test(err.errorMessage || "") ? err.seconds : null;
    const retryAt = err.isLimit ? err.retryAt : floodSec ? new Date(Date.now() + floodSec * 1000) : null;
    if (retryAt && doc.attempts < MAX_ATTEMPTS) {
      return finish(doc, "pending", `Чекає: ${err.message}`, {
        runAt: new Date(new Date(retryAt).getTime() + randomMs(10, 120)),
      });
    }
    if (err.isLimit || err.status === 400) return finish(doc, "skipped", err.message);
    return finish(doc, "failed", err.errorMessage || err.message);
  }
}

// Days after which a channel joined here is left; 0 = never.
function leaveAfterDays(account) {
  const days = Number(account?.autoJoin?.leaveAfterDays);
  return Number.isFinite(days) && days > 0 ? days : 0;
}

// When the channel of a join is to be left, or null (not joined here, already
// left, leaving off).
function leaveAtOf(doc, days) {
  if (!days || !doc.doneAt || doc.leaveStatus) return null;
  if (!["done", "requested"].includes(doc.status)) return null;
  return new Date(new Date(doc.doneAt).getTime() + days * DAY);
}

// Leaves the channel of one join whose time has come. Joins the account did
// not make (status "already") are never queued for it. -> the doc.
async function runLeave(account, doc) {
  doc.leaveAttempts = (doc.leaveAttempts || 0) + 1;
  try {
    const result = await telegramService.leaveChat(account, { chatId: doc.chatId, link: doc.link });
    const left = result.status === "left";
    Object.assign(doc, {
      leaveStatus: left ? "left" : "not_member",
      leaveReason: left ? "" : "Акаунта вже не було в цьому каналі",
      leaveRetryAt: null,
      leftAt: new Date(),
    });
  } catch (err) {
    const floodSec = /^FLOOD_WAIT/.test(err.errorMessage || "") ? err.seconds : null;
    if (floodSec && doc.leaveAttempts < MAX_ATTEMPTS) {
      Object.assign(doc, {
        leaveReason: `Вихід чекає: ${err.message}`,
        leaveRetryAt: new Date(Date.now() + floodSec * 1000 + randomMs(10, 120)),
      });
    } else {
      Object.assign(doc, {
        leaveStatus: "failed",
        leaveReason: `Не вдалося вийти: ${err.errorMessage || err.message}`,
        leaveRetryAt: null,
      });
    }
  }
  await doc.save();
  return doc;
}

// Due actions of an account, oldest first: private messages first, then one
// join, and one channel to leave. Leaving does not depend on auto-join being on:
// channels joined while it was on are still left in time.
async function dueActions(account, now = new Date()) {
  const base = { account: account._id, status: "pending", runAt: { $lte: now } };
  const days = leaveAfterDays(account);
  const [dms, join, leave] = await Promise.all([
    account.groupReplyDm?.enabled
      ? TelegramInboxAction.find({ ...base, kind: "group_dm" }).sort({ runAt: 1 }).limit(5)
      : [],
    account.autoJoin?.enabled
      ? TelegramInboxAction.findOne({ ...base, kind: "join" }).sort({ runAt: 1 })
      : null,
    days
      ? TelegramInboxAction.findOne({
          account: account._id,
          kind: "join",
          status: { $in: ["done", "requested"] },
          leaveStatus: { $in: ["", null] },
          doneAt: { $lte: new Date(now.getTime() - days * DAY) },
          $or: [{ leaveRetryAt: null }, { leaveRetryAt: { $lte: now } }],
        }).sort({ doneAt: 1 })
      : null,
  ]);
  return { dms, join, leave };
}

// Unread replies to the account's messages in a group (what was missed while
// the worker was not listening), then marks them read. -> handled count.
async function sweepMentions(account, client, dialog, opts) {
  const res = await client.invoke(
    new Api.messages.GetUnreadMentions({
      peer: dialog.inputEntity,
      offsetId: 0,
      addOffset: 0,
      limit: 20,
      maxId: 0,
      minId: 0,
    }),
  );
  const ids = (res.messages || []).map((m) => m.id).filter(Boolean);
  let handled = 0;
  if (ids.length) {
    const messages = await client.getMessages(dialog.inputEntity, { ids });
    const notBefore = Date.now() - (opts.catchUpHours || 12) * 3600 * 1000;
    for (const message of messages) {
      if (!message || message.date * 1000 < notBefore) continue;
      if (await handleGroupMessage(account, message, opts)) handled += 1;
    }
  }
  await client.invoke(new Api.messages.ReadMentions({ peer: dialog.inputEntity })).catch(() => {});
  return handled;
}

// leaveAfterDays: the account's setting, to show when each channel is left.
async function listActions(accountId, { kind, status, limit = 50, leaveAfterDays: days = 0 } = {}) {
  const filter = { account: accountId };
  if (kind) filter.kind = kind;
  if (status) filter.status = status;
  const rows = await TelegramInboxAction.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
  return rows.map((row) => (row.kind === "join" ? { ...row, leaveAt: leaveAtOf(row, days) } : row));
}

module.exports = {
  linksToJoin,
  isPerson,
  queueJoins,
  handleGroupMessage,
  handlePrivateMessage,
  sendGroupDm,
  runJoin,
  runLeave,
  leaveAtOf,
  dueActions,
  sweepMentions,
  listActions,
  randomMs,
  subscriptionState,
  alreadySubscribedReply,
};
