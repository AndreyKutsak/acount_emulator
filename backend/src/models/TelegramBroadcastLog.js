const mongoose = require("mongoose");

// Одна спроба розсилки: надіслано, пропущено (ліміт, пауза) або помилка.
const telegramBroadcastLogSchema = new mongoose.Schema(
  {
    task: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TelegramBroadcastTask",
      default: null,
    },
    account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TelegramAccount",
      required: true,
    },
    chatId: { type: String, required: true },
    chatTitle: { type: String, default: "" },
    text: { type: String, default: "" },
    messageId: { type: Number, default: null },
    messageUrl: { type: String, default: "" },
    // Посилання в надісланому тексті та чим вони виявились.
    links: {
      type: [{ raw: String, kind: String, label: String, _id: false }],
      default: [],
    },
    status: { type: String, enum: ["sent", "skipped", "failed"], required: true },
    reason: { type: String, default: "" },
    trigger: { type: String, enum: ["schedule", "manual"], default: "schedule" },
  },
  { timestamps: true },
);

telegramBroadcastLogSchema.index({ task: 1, createdAt: -1 });
telegramBroadcastLogSchema.index({ account: 1, createdAt: -1 });

module.exports = mongoose.model("TelegramBroadcastLog", telegramBroadcastLogSchema);
