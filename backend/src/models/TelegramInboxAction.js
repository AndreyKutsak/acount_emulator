const mongoose = require("mongoose");

// What the account did by itself in answer to incoming messages:
//   group_dm - someone replied to the account's message in a group, the account
//              wrote to them in private (settings: account.groupReplyDm);
//   join     - someone sent a link to a channel, the account joined it
//              (settings: account.autoJoin). Joins wait in a queue (status
//              "pending", runAt) so they go one by one with pauses.
// See services/telegramAutoReply.js.
const telegramInboxActionSchema = new mongoose.Schema(
  {
    account: { type: mongoose.Schema.Types.ObjectId, ref: "TelegramAccount", required: true },
    kind: { type: String, enum: ["group_dm", "join"], required: true },
    // Where the trigger came from: a private chat or a reply in a group.
    source: { type: String, enum: ["private", "group_reply"], required: true },
    // Keeps one action per trigger: "<chatId>:<messageId>" for group_dm, the
    // link (invite:<hash> / user:<name>) for join.
    dedupeKey: { type: String, required: true },
    // The group the reply was written in (or, for a join, the chat joined).
    chatId: { type: String, default: "" },
    chatTitle: { type: String, default: "" },
    messageId: { type: Number, default: null },
    // The person who replied / sent the link.
    peerId: { type: String, default: "" },
    peerName: { type: String, default: "" },
    peerUsername: { type: String, default: "" },
    incomingText: { type: String, default: "" },
    link: { type: String, default: "" },
    // The private message sent (group_dm).
    text: { type: String, default: "" },
    // pending:   join waiting for its turn (runAt);
    // done:      sent / joined;
    // requested: join request sent to a chat that approves members;
    // already:   the account is already in that chat;
    // skipped:   deliberately not done (limits, not a channel, already written);
    // failed:    Telegram returned an error.
    status: {
      type: String,
      enum: ["pending", "done", "requested", "already", "skipped", "failed"],
      required: true,
    },
    reason: { type: String, default: "" },
    runAt: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    doneAt: { type: Date, default: null },
    // Leaving a channel joined here (status done/requested) after
    // account.autoJoin.leaveAfterDays, counted from doneAt:
    //   ""          - not left yet (or leaving is off);
    //   left        - the account left it (leftAt);
    //   not_member  - it was no longer there (left by hand, request declined);
    //   failed      - Telegram returned an error (leaveReason).
    leaveStatus: { type: String, enum: ["", "left", "not_member", "failed"], default: "" },
    leaveReason: { type: String, default: "" },
    leaveAttempts: { type: Number, default: 0 },
    // A leave postponed by FLOOD_WAIT waits until then.
    leaveRetryAt: { type: Date, default: null },
    leftAt: { type: Date, default: null },
  },
  { timestamps: true },
);

telegramInboxActionSchema.index({ account: 1, kind: 1, dedupeKey: 1 }, { unique: true });
telegramInboxActionSchema.index({ account: 1, createdAt: -1 });
telegramInboxActionSchema.index({ account: 1, kind: 1, status: 1, runAt: 1 });
telegramInboxActionSchema.index({ account: 1, kind: 1, peerId: 1, status: 1 });
telegramInboxActionSchema.index({ account: 1, kind: 1, leaveStatus: 1, doneAt: 1 });

module.exports = mongoose.model("TelegramInboxAction", telegramInboxActionSchema);
