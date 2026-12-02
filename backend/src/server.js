require("dotenv").config();
const app = require("./app");
const connectDB = require("./config/db");
const browserService = require("./services/browserService");
const vpnCheckService = require("./services/vpnCheckService");
const scheduler = require("./services/scheduler");
const telegramAutoComment = require("./services/telegramAutoComment");
const telegramAutoReply = require("./services/telegramAutoReply");
const telegramBroadcast = require("./services/telegramBroadcast");
const emulatorService = require("./services/emulatorService");
const TelegramAccount = require("./models/TelegramAccount");
const postWords = require("./services/postWords");
const runtimeConfig = require("./services/runtimeConfig");
const registration = require("./services/registration");

const PORT = process.env.PORT || 5000;
const VPN_CHECK_INTERVAL_MS =
  Number(process.env.VPN_CHECK_INTERVAL_MS) || 5 * 60 * 1000;

connectDB()
  // The old unconditional unique index on phone is replaced by one that ignores
  // empty phones (QR / session logins); syncIndexes drops the old one.
  .then(() => TelegramAccount.syncIndexes())
  // Заборонені слова для постів: з бази (першого запуску - стандартний набір).
  .then(() => postWords.init())
  // Реєстрації, що були «в роботі» під час зупинки сервера, не мають потоку - закриваємо їх.
  .then(() => registration.getService().recoverStale())
  .then((n) => n && console.warn(`[registration] незавершених реєстрацій закрито: ${n}`))
  .then(() => {
    const server = app.listen(PORT, () =>
      console.log(`Server running on port ${PORT}`),
    );
    // Фонові задачі працюють, лише поки конфігурація застосунку дійсна:
    // стала недійсною - зупиняються, поновилась - запускаються.
    let jobsRunning = false;
    let autostarted = false;
    const startJobs = () => {
      if (jobsRunning) return;
      jobsRunning = true;
      vpnCheckService.startScheduledChecks(VPN_CHECK_INTERVAL_MS);
      scheduler.startScheduledChecks();
      telegramAutoComment.start();
      telegramAutoReply.start();
      telegramBroadcast.start();

      // Автостарт Android-емулятора (ANDROID_AUTOSTART=true). Із затримкою — щоб
      // ManyFaces (:8000) встиг піднятись, якщо все стартує разом (start-all.bat).
      if (process.env.ANDROID_AUTOSTART === "true" && !autostarted) {
        autostarted = true;
        setTimeout(() => {
          emulatorService
            .autostart()
            .then((r) => console.log("[android] autostart:", JSON.stringify(r)))
            .catch((err) =>
              console.warn("[android] autostart failed:", err.message),
            );
        }, 8000);
      }
    };
    const stopJobs = () => {
      if (!jobsRunning) return;
      jobsRunning = false;
      vpnCheckService.stopScheduledChecks();
      scheduler.stopScheduledChecks();
      telegramAutoComment.stop();
      telegramAutoReply.stop();
      telegramBroadcast.stop();
    };
    const rc = runtimeConfig.get();
    rc.onChange((s) => {
      if (s.ready) {
        console.log("[rc] конфігурація дійсна - фонові задачі запущено");
        startJobs();
      } else {
        console.warn(`[rc] конфігурація недійсна (${s.reason}) - фонові задачі зупинено`);
        stopJobs();
      }
    });
    rc.start();

    const shutdown = async () => {
      rc.stop();
      stopJobs();
      await browserService.closeAllSessions();
      server.close(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  })
  .catch((err) => {
    console.error("Failed to connect to MongoDB", err);
    process.exit(1);
  });
