const mongoose = require("mongoose");

// Дані для автоматичної реєстрації нового акаунта (пошта, пароль, ім'я, прізвище) і стан спроби.
//
// Статуси:
//   new            - ще не використовувалась, її може взяти автореєстрація;
//   in_progress    - агент заповнює форму / вводить код;
//   awaiting_code  - форма відправлена, чекаємо код із пошти (IMAP або введений вручну);
//   registered     - реєстрація завершена, створено SocialAccount (пошта зайнята цим акаунтом);
//   used           - код із пошти вже запитували (пошта "спалена" на платформі), але реєстрацію
//                    не завершено; автоматично більше не береться, повернути в new можна вручну;
//   failed         - збій до запиту коду (пристрій, агент): пошту можна пробувати знову.
const STATUSES = ["new", "in_progress", "awaiting_code", "registered", "used", "failed"];
// Статуси, з яких автореєстрація може взяти запис.
const AVAILABLE = ["new", "failed"];
const RUNNING = ["in_progress", "awaiting_code"];

const registrationSchema = new mongoose.Schema(
  {
    platform: { type: String, enum: ["threads"], default: "threads" },
    email: { type: String, required: true, trim: true, lowercase: true },
    passwordEncrypted: { type: String, required: true },
    firstName: { type: String, default: "", trim: true },
    lastName: { type: String, default: "", trim: true },
    // Бажане ім'я користувача (логін) у застосунку; порожнє - обере сам застосунок.
    username: { type: String, default: "", trim: true },
    // Необов'язково: дата народження, якщо форма її просить (рядок як у формі, напр. 1995-04-17).
    birthDate: { type: String, default: "", trim: true },
    // Доступ до скриньки, щоб бекенд сам дістав код із листа. Без пароля скриньки код вводиться вручну.
    mail: {
      host: { type: String, default: "" },
      port: { type: Number, default: 993 },
      secure: { type: Boolean, default: true },
      user: { type: String, default: "" },
      passwordEncrypted: { type: String, default: "" },
    },
    status: { type: String, enum: STATUSES, default: "new" },
    stage: { type: String, default: "" },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: "" },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    // Момент, коли застосунок попросив код: відтоді пошта вважається використаною.
    codeRequestedAt: { type: Date, default: null },
    serial: { type: String, default: "" },
    socialAccount: { type: mongoose.Schema.Types.ObjectId, ref: "SocialAccount", default: null },
  },
  { timestamps: true },
);

registrationSchema.index({ platform: 1, email: 1 }, { unique: true });
registrationSchema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model("Registration", registrationSchema);
module.exports.STATUSES = STATUSES;
module.exports.AVAILABLE = AVAILABLE;
module.exports.RUNNING = RUNNING;
