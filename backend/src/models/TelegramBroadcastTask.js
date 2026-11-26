const mongoose = require("mongoose");
const { DEFAULT_TIMEZONE } = require("../services/zonedTime");

// «Від цього акаунта в цей чат надсилати одне з цих повідомлень кожні N хвилин
// у робочі години». Виконує services/telegramBroadcast.js.
const telegramBroadcastTaskSchema = new mongoose.Schema(
  {
    account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TelegramAccount",
      required: true,
    },
    // Позначений id чату (-1001234567890), як у списку чатів акаунта.
    chatId: { type: String, required: true },
    chatTitle: { type: String, default: "" },
    chatUsername: { type: String, default: "" },
    chatType: { type: String, enum: ["group", "supergroup", "channel"], required: true },
    // Варіанти тексту; щоразу береться інший, ніж минулого разу. Spintax {a|b}
    // і {привітання} розгортаються під час надсилання.
    messages: { type: [String], default: [] },
    // Примітка чату про посилання:
    //   telegram - лише посилання на Telegram-групи;
    //   any      - будь-який сайт.
    linkPolicy: { type: String, enum: ["telegram", "any"], default: "telegram" },
    enabled: { type: Boolean, default: true },
    schedule: {
      timezone: { type: String, default: DEFAULT_TIMEZONE },
      // 0 = неділя ... 6 = субота.
      days: { type: [Number], default: () => [0, 1, 2, 3, 4, 5, 6] },
      activeFrom: { type: String, default: "09:00" },
      activeTo: { type: String, default: "21:00" },
      // Раз на скільки хвилин надсилати і на скільки хвилин випадково зсувати
      // кожне надсилання (± jitter), щоб не було рівно «щогодини о :00».
      intervalMinutes: { type: Number, default: 180, min: 5, max: 10080 },
      jitterMinutes: { type: Number, default: 15, min: 0, max: 720 },
      maxPerDay: { type: Number, default: 3, min: 1, max: 100 },
    },
    // Коли наступне надсилання за розкладом.
    nextRunAt: { type: Date, default: null },
    lastSentAt: { type: Date, default: null },
    lastMessageIndex: { type: Number, default: -1 },
    lastError: { type: String, default: "" },
    lastErrorAt: { type: Date, default: null },
    stats: {
      sent: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
    },
  },
  { timestamps: true },
);

// Одна розсилка на чат від одного акаунта: кілька паралельних розсилок у той
// самий чат - прямий шлях до бану за спам.
telegramBroadcastTaskSchema.index({ account: 1, chatId: 1 }, { unique: true });
telegramBroadcastTaskSchema.index({ enabled: 1, nextRunAt: 1 });

module.exports = mongoose.model("TelegramBroadcastTask", telegramBroadcastTaskSchema);
