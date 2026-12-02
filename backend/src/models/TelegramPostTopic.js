const mongoose = require("mongoose");

// A topic ("type") set by hand for one Telegram post. It overrides the automatic
// keyword classification: auto-comments use it, and the posts list shows it.
const telegramPostTopicSchema = new mongoose.Schema(
  {
    chatId: { type: String, required: true },
    postId: { type: Number, required: true },
    // TelegramCommentTopic.name
    topic: { type: String, required: true, trim: true },
  },
  { timestamps: true },
);

telegramPostTopicSchema.index({ chatId: 1, postId: 1 }, { unique: true });

module.exports = mongoose.model("TelegramPostTopic", telegramPostTopicSchema);
