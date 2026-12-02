const SocialAccount = require("../models/SocialAccount");
const Post = require("../models/Post");
const ThreadsComment = require("../models/ThreadsComment");
const { decrypt } = require("./cryptoService");
const threadsMcpService = require("./threadsMcpService");
const browserService = require("./browserService");
const loginStrategies = require("./loginStrategies");
const publishStrategies = require("./publishStrategies");
const scrapeStrategies = require("./scrapeStrategies");
const androidBridge = require("./androidBridgeService");
const androidOrchestrator = require("./androidOrchestrator");
const androidMetrics = require("./androidMetrics");
const { downloadAllToTempFiles, cleanupTempFiles } = require("./tempDownload");
const { captureAuthDebug } = require("./authDebugService");
const { isResting, scheduleRest, sleep, randomInt } = require("./humanize");
const postPlan = require("./postPlan");
const postMedia = require("./postMedia");
const jobTemplate = require("./threadsJobTemplate");

// Background "bot farm" loop. Everything the UI can trigger by hand (publish a
// scheduled post, refresh metrics, fetch Threads comments) is also run here on a
// timer, so the farm keeps working unattended:
//   * posts with scheduledAt in the past and still-pending accounts get published,
//   * published posts with a stored postUrl get their metrics re-scraped,
//   * threads accounts get their posts scanned for new comments.
// Every automated action schedules a rest window for the account (see humanize.js)
// so activity stays staggered instead of hammering platforms at a fixed cadence.

let intervalHandle = null;
let running = false;
let lastRunAt = null;
let lastSummary = null;

const ENABLED = process.env.SCHEDULER_ENABLED !== "false";
const INTERVAL_MS = Number(process.env.SCHEDULER_INTERVAL_MS) || 60 * 1000;
// Коли true — пости для Threads публікуються через нативний застосунок в Android-
// емуляторі (міст uiautomator2), а не через веб. Потрібні запущений ManyFaces-
// емулятор, Android-міст (automation/bridge.py) і авторизований Threads у застосунку.
const ANDROID_THREADS_POSTING = process.env.ANDROID_THREADS_POSTING === "true";
// Запобіжник: якщо false — планувальник ЗАПОВНЮЄ композер, але НЕ натискає Post
// (безпечний прогін розкладу без реальних публікацій). true = реальна публікація.
const ANDROID_THREADS_PUBLISH = process.env.ANDROID_THREADS_PUBLISH !== "false";
// Коли акаунт має телефон (androidSerial — фізичний, androidProfileId — емулятор ManyFaces) — публікація йде через оркестратор: піднятти
// саме його профіль-телефон, запостити, закрити застосунок і згасити емулятор.
// ANDROID_STOP_AFTER_POST=false лишає емулятор увімкненим після поста.
const ANDROID_STOP_AFTER_POST = process.env.ANDROID_STOP_AFTER_POST !== "false";
// Як часто (на акаунт) збирати перегляди/лайки/відповіді зі «Статистики» Threads
// на емуляторі. Кожен збір піднімає телефон (~2-3 хв), тож не частіше кількох
// годин. ANDROID_METRICS_INTERVAL_MS=0 вимикає автоматичний збір. Після кожної
// публікації статистика знімається в тому ж сеансі (ANDROID_METRICS_AFTER_POST),
// і відлік інтервалу починається заново - окремий збір лишається для днів без постів.
const ANDROID_METRICS_INTERVAL_MS = Number(
  process.env.ANDROID_METRICS_INTERVAL_MS ?? 6 * 60 * 60 * 1000,
);

// Kept in sync with automationController.recordAuthResult — records whether a login
// (or a publish that includes a login) succeeded, so the account table reflects the
// real state instead of "unknown" forever.
async function recordAuthResult(account, loggedIn, err, debugInfo) {
  if (loggedIn) {
    account.authStatus = "authorized";
    account.authError = "";
    account.authDebug = undefined;
  } else {
    account.authStatus =
      err?.code === "LOGIN_NOT_CONFIRMED" ? "blocked" : "failed";
    account.authError = err?.message || "";
    account.authDebug = debugInfo || undefined;
  }
  account.authCheckedAt = new Date();
  await account.save();
}

// Publishes one post to one account. Mirrors automationController.publishPostForAccount
// but without req/res, so it can be reused by the background loop.
async function publishToAccount(post, account, entry) {
  if (isResting(account)) {
    return {
      published: false,
      skipped: "resting",
      restUntil: account.restUntil,
    };
  }

  const postText = post.text;
  const urls = post.images || [];
  console.log(`${new Date().toISOString()} [scheduler] publish start post=${post._id} account=${account.username}`);

  try {
    if (account.platform === "threads") {
      // Шлях через Android-емулятор: ті самі дії, що й уручну (відкрити Threads,
      // ввести текст, натиснути Post) — виконує flows.threads_post через міст.
      if (ANDROID_THREADS_POSTING) {
        const publishReal = ANDROID_THREADS_PUBLISH;
        let result;
        let via;
        if (androidOrchestrator.hasPhone(account)) {
          // Повний життєвий цикл на власному профілі-телефоні акаунта.
          // Фото поста - локальні файли, які оркестратор заллє в галерею телефону.
          const media = await postMedia.localFiles(urls);
          try {
            result = await androidOrchestrator.runForAccount(
              account,
              { type: "threadsPost", text: postText, publish: publishReal, media: media.paths },
              {
                stopAfter: ANDROID_STOP_AFTER_POST,
                metricsAfterPost: androidMetrics.AFTER_POST,
                dmAfter: true,
              },
            );
          } finally {
            media.cleanup();
          }
          via = "orchestrator";
        } else {
          // Фолбек: єдиний уже запущений емулятор (один спільний пристрій).
          result = await androidBridge.threadsPost(postText, publishReal);
          via = "emulator";
        }
        let metrics = null;
        if (publishReal) {
          entry.status = "published";
          entry.publishedAt = new Date();
          entry.lastError = "";
          await post.save();
          await recordAuthResult(account, true, null);
          // Статистика, знята в тому ж сеансі; пост уже збережено як published.
          metrics = await androidMetrics.applyAfterPost(account, result);
        }
        account.restUntil = scheduleRest();
        await account.save();
        console.log(
          `${new Date().toISOString()} [scheduler] publish ok post=${post._id} account=${account.username}`,
          `via=${via} confirmed=${result?.result?.confirmed ?? result?.confirmed}`,
        );
        return {
          published: publishReal,
          via,
          dryRun: !publishReal,
          info: result,
          metrics,
        };
      }

      let tempPaths = [];
      try {
        const password = decrypt(account.passwordEncrypted);
        if (urls.length > 0) tempPaths = await downloadAllToTempFiles(urls);
        const result = await threadsMcpService.createPost(
          account,
          password,
          postText,
          tempPaths,
        );
        await recordAuthResult(account, true, null);

        entry.status = "published";
        entry.publishedAt = new Date();
        if (result?.postUrl) entry.postUrl = result.postUrl;
        await post.save();
        account.restUntil = scheduleRest();
        await account.save();
        return { published: true };
      } finally {
        cleanupTempFiles(tempPaths);
      }
    }

    const session = await browserService.createSession({
      accountId: account._id.toString(),
      label: "scheduled-publish",
      userAgent: account.userAgent || null,
      profileId: account.profileId || null,
    });

    let tempPaths = [];
    try {
      try {
        const password = decrypt(account.passwordEncrypted);
        await loginStrategies.login(session.page, {
          platform: account.platform,
          username: account.username,
          password,
        });
        await recordAuthResult(account, true, null);
      } catch (err) {
        const debugInfo = await captureAuthDebug(session.page);
        await recordAuthResult(account, false, err, debugInfo);
        throw new Error(`Login failed: ${err.message}`);
      }

      if (urls.length > 0) tempPaths = await downloadAllToTempFiles(urls);
      const result = await publishStrategies.publishPost(session.page, {
        platform: account.platform,
        text: postText,
        imagePaths: tempPaths,
        username: account.username,
      });

      entry.status = "published";
      entry.publishedAt = new Date();
      if (result?.postUrl) entry.postUrl = result.postUrl;
      await post.save();
      account.restUntil = scheduleRest();
      await account.save();
      return { published: true };
    } finally {
      cleanupTempFiles(tempPaths);
      await browserService.closeSession(session.id);
    }
  } catch (err) {
    if (err.code === "PROFILE_BUSY") {
      console.log(
        `${new Date().toISOString()} [scheduler] publish skipped post=${post._id} account=${account.username}: phone busy`,
      );
      return { published: false, skipped: "busy" };
    }
    console.error(
      `${new Date().toISOString()} [scheduler] publish FAILED post=${post._id} account=${account.username}:`,
      err.message,
    );
    entry.status = "failed";
    entry.lastError = String(err.message || "").slice(0, 500);
    await post.save();
    await recordAuthResult(account, false, err).catch(() => {});
    // On failure still rest the account briefly so a broken selector doesn't turn
    // into a hammer loop on the next tick.
    account.restUntil = scheduleRest();
    await account.save().catch(() => {});
    return { published: false, error: err.message };
  }
}

async function publishDuePosts() {
  const due = await Post.find({
    scheduledAt: { $ne: null, $lte: new Date() },
    accounts: { $elemMatch: { status: "pending" } },
  }).populate(
    "accounts.account",
    "platform username displayName userAgent profileId androidProfileId androidSerial dmAutoReply commentAutoReply",
  );

  const summary = [];
  for (const post of due) {
    for (const entry of post.accounts) {
      if (entry.status !== "pending") continue;
      const account = entry.account;
      if (!account) {
        summary.push({
          postId: post._id,
          username: "deleted-account",
          error: "Account not found",
        });
        continue;
      }
      // Шаблон вакансії: пост не за шаблоном не публікується, але лишається pending -
      // після виправлення тексту піде сам.
      const tplReason = account.platform === "threads" && jobTemplate.publishBlockReason(post.text, { useTemplate: post.jobTemplate !== false });
      if (tplReason) {
        summary.push({
          postId: post._id,
          accountId: account._id,
          username: account.username,
          platform: account.platform,
          published: false,
          skipped: "job_template",
          error: tplReason,
        });
        continue;
      }
      // Ліміт постів на день: зайве лишається pending і піде наступної доби.
      if (
        account.platform === "threads" &&
        (await postPlan.publishedToday(account._id)) >= postPlan.DAILY_MAX
      ) {
        summary.push({
          postId: post._id,
          accountId: account._id,
          username: account.username,
          platform: account.platform,
          published: false,
          skipped: "daily_limit",
        });
        continue;
      }
      const result = await publishToAccount(post, account, entry);
      summary.push({
        postId: post._id,
        accountId: account._id,
        username: account.username,
        platform: account.platform,
        published: result.published,
        skipped: result.skipped,
        error: result.error,
      });
      if (result.published) {
        await sleep(randomInt(800, 2500)); // stagger multiple accounts on one post
      }
    }
  }
  return summary;
}

// Re-scrapes metrics for published posts that have a stored URL. The account's rest
// window (set after every action) is the throttle — a post is only re-checked once
// its account has finished resting, which keeps the cadence human instead of fixed.
async function refreshPublishedMetrics() {
  const posts = await Post.find({
    accounts: { $elemMatch: { status: "published", postUrl: { $ne: "" } } },
  }).populate(
    "accounts.account",
    "platform username displayName userAgent profileId",
  );

  const summary = [];
  for (const post of posts) {
    for (const entry of post.accounts) {
      if (entry.status !== "published" || !entry.postUrl) continue;
      const account = entry.account;
      if (!account) continue;
      if (isResting(account)) {
        summary.push({
          postId: post._id,
          username: account.username,
          skipped: "resting",
        });
        continue;
      }

      const session = await browserService.createSession({
        accountId: account._id.toString(),
        label: "scheduled-metrics",
        userAgent: account.userAgent || null,
        profileId: account.profileId || null,
      });
      try {
        try {
          const password = decrypt(account.passwordEncrypted);
          await loginStrategies.login(session.page, {
            platform: account.platform,
            username: account.username,
            password,
          });
          await recordAuthResult(account, true, null);
        } catch (err) {
          const debugInfo = await captureAuthDebug(session.page);
          await recordAuthResult(account, false, err, debugInfo);
          throw new Error(`Login failed: ${err.message}`);
        }

        await session.page.goto(entry.postUrl, {
          waitUntil: "domcontentloaded",
        });
        await session.page
          .waitForLoadState("networkidle", { timeout: 30000 })
          .catch(() => {});
        const metrics = await scrapeStrategies.extractMetrics(
          session.page,
          account.platform,
        );

        if (metrics.views !== undefined) entry.views = metrics.views;
        if (metrics.likes !== undefined) entry.likes = metrics.likes;
        if (metrics.comments !== undefined) entry.comments = metrics.comments;
        await post.save();
        summary.push({
          postId: post._id,
          username: account.username,
          refreshed: true,
        });
      } catch (err) {
        summary.push({
          postId: post._id,
          username: account.username,
          error: err.message,
        });
      } finally {
        await browserService.closeSession(session.id);
      }

      account.restUntil = scheduleRest();
      await account.save().catch(() => {});
      await sleep(randomInt(800, 2000));
    }
  }
  return summary;
}

// Метрики постів, опублікованих через Android (у них немає postUrl для веб-
// скрапера): раз на ANDROID_METRICS_INTERVAL_MS піднімаємо телефон акаунта й
// читаємо «Статистику» Threads. Лише для акаунтів зі свіжими публікаціями.
async function refreshAndroidMetrics() {
  if (!ANDROID_THREADS_POSTING || !(ANDROID_METRICS_INTERVAL_MS > 0)) return [];
  const accounts = await SocialAccount.find({
    platform: "threads",
    $or: [
      { androidProfileId: { $nin: [null, ""] } },
      { androidSerial: { $nin: [null, ""] } },
    ],
  });
  const summary = [];
  for (const account of accounts) {
    const last = account.androidMetricsAt ? account.androidMetricsAt.getTime() : 0;
    if (Date.now() - last < ANDROID_METRICS_INTERVAL_MS) continue;
    if (isResting(account)) continue;
    if (!(await androidMetrics.hasRecentPublished(account._id))) continue;
    try {
      const r = await androidMetrics.collectForAccount(account, {
        stopAfter: ANDROID_STOP_AFTER_POST,
      });
      summary.push({ username: account.username, refreshed: true, matched: r.matched.length });
    } catch (err) {
      if (err.code === "PROFILE_BUSY") continue; // повторимо на наступному тіку
      console.error(
        `${new Date().toISOString()} [scheduler] android metrics FAILED account=${account.username}:`,
        err.message,
      );
      // Не довбати зламаний телефон щотіку — наступна спроба через інтервал.
      account.androidMetricsAt = new Date();
      await account.save().catch(() => {});
      summary.push({ username: account.username, error: err.message });
    }
  }
  return summary;
}

// Fetches new comments for every published threads post. Reuses the MCP-driven
// scraper (threadsMcpService.fetchComments) and upserts into ThreadsComment keyed by
// (account, postUrl, author+text hash) so re-scans don't duplicate rows.
async function fetchThreadsComments() {
  const accounts = await SocialAccount.find({ platform: "threads" });
  const summary = [];
  for (const account of accounts) {
    if (isResting(account)) {
      summary.push({
        accountId: account._id,
        username: account.username,
        skipped: "resting",
      });
      continue;
    }

    const posts = await Post.find({
      accounts: { $elemMatch: { account: account._id, postUrl: { $ne: "" } } },
    });

    let fetched = 0;
    let error = null;
    try {
      const password = decrypt(account.passwordEncrypted);
      for (const post of posts) {
        const entry = post.accounts.find(
          (a) => a.account.toString() === account._id.toString(),
        );
        if (!entry?.postUrl) continue;

        const replies = await threadsMcpService.fetchComments(
          account,
          password,
          entry.postUrl,
        );
        for (const reply of replies) {
          const commentKey = threadsMcpService.makeCommentKey(
            reply.author,
            reply.text,
          );
          await ThreadsComment.findOneAndUpdate(
            { account: account._id, postUrl: entry.postUrl, commentKey },
            {
              $setOnInsert: {
                account: account._id,
                post: post._id,
                postUrl: entry.postUrl,
                commentKey,
                author: reply.author || "",
                text: reply.text || "",
                status: "new",
              },
              $set: { fetchedAt: new Date() },
            },
            { upsert: true, new: true },
          );
          fetched += 1;
        }
        await sleep(randomInt(800, 2500));
      }
    } catch (err) {
      error = err.message;
    }

    account.restUntil = scheduleRest();
    await account.save().catch(() => {});

    summary.push({
      accountId: account._id,
      username: account.username,
      fetched,
      error,
    });
  }
  return summary;
}

async function tick() {
  if (running) return lastSummary;
  running = true;
  try {
    lastSummary = {
      startedAt: new Date(),
      published: [],
      metrics: [],
      comments: [],
    };
    lastSummary.published = await publishDuePosts();
    lastSummary.metrics = await refreshPublishedMetrics();
    lastSummary.metrics.push(...(await refreshAndroidMetrics()));
    lastSummary.comments = await fetchThreadsComments();
    lastRunAt = new Date();
    logSummary();
    return lastSummary;
  } finally {
    running = false;
  }
}

function logSummary() {
  const { published, metrics, comments } = lastSummary || {};
  const publishedCount = (published || []).filter((p) => p.published).length;
  const refreshedCount = (metrics || []).filter((m) => m.refreshed).length;
  const commentsFetched = (comments || []).reduce(
    (acc, c) => acc + (c.fetched || 0),
    0,
  );
  console.log(
    `[scheduler] tick done: published=${publishedCount}, metrics=${refreshedCount}, comments=${commentsFetched}`,
  );
}

function startScheduledChecks(intervalMs = INTERVAL_MS) {
  if (!ENABLED) {
    console.log("[scheduler] disabled (SCHEDULER_ENABLED=false)");
    return null;
  }
  if (intervalHandle) return intervalHandle;

  // First tick shortly after boot, then on the interval. A rejected promise must
  // never kill the loop.
  setTimeout(
    () =>
      tick().catch((err) =>
        console.error("[scheduler] tick failed:", err.message),
      ),
    3000,
  );

  intervalHandle = setInterval(() => {
    tick().catch((err) =>
      console.error("[scheduler] tick failed:", err.message),
    );
  }, intervalMs);

  console.log(`[scheduler] running every ${intervalMs}ms`);
  return intervalHandle;
}

function stopScheduledChecks() {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

function getStatus() {
  return {
    enabled: ENABLED,
    running,
    intervalMs: INTERVAL_MS,
    lastRunAt,
    lastSummary,
  };
}

module.exports = {
  tick,
  startScheduledChecks,
  stopScheduledChecks,
  getStatus,
};
