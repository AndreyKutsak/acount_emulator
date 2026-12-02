const path = require("path");
const express = require("express");
const cors = require("cors");
const itemRoutes = require("./routes/itemRoutes");
const vpnServerRoutes = require("./routes/vpnServerRoutes");
const vpnSessionRoutes = require("./routes/vpnSessionRoutes");
const socialAccountRoutes = require("./routes/socialAccountRoutes");
const postRoutes = require("./routes/postRoutes");
const automationRoutes = require("./routes/automationRoutes");
const threadsCommentRoutes = require("./routes/threadsCommentRoutes");
const threadsDmRoutes = require("./routes/threadsDmRoutes");
const postWordRoutes = require("./routes/postWordRoutes");
const statsRoutes = require("./routes/statsRoutes");
const schedulerRoutes = require("./routes/schedulerRoutes");
const telegramRoutes = require("./routes/telegramRoutes");
const androidRoutes = require("./routes/androidRoutes");
const registrationRoutes = require("./routes/registrationRoutes");
const manyfacesProxy = require("./routes/manyfacesProxy");
const runtimeRoutes = require("./routes/runtimeRoutes");
const requireReady = require("./middleware/requireReady");
const { notFound, errorHandler } = require("./middleware/errorHandler");

const app = express();

app.use(cors({ origin: process.env.CLIENT_URL || "http://localhost:5173" }));

// Конфігурація застосунку доступна завжди, решта маршрутів - лише коли вона дійсна.
app.get("/api/health", (req, res) => res.json({ status: "ok" }));
app.use("/api/runtime", runtimeRoutes);
app.use(["/api", manyfacesProxy.PREFIX, "/uploads"], requireReady);

// ManyFaces за адресою сайту - до express.json(), бо тіло пересилається як є.
app.use(manyfacesProxy.PREFIX, manyfacesProxy.router);
app.use(express.json());

app.use("/uploads", express.static(path.join(__dirname, "..", "uploads")));

app.use("/api/items", itemRoutes);
app.use("/api/vpn-servers", vpnServerRoutes);
app.use("/api/vpn-sessions", vpnSessionRoutes);
app.use("/api/social-accounts", socialAccountRoutes);
app.use("/api/posts", postRoutes);
app.use("/api/automation", automationRoutes);
app.use("/api/threads-comments", threadsCommentRoutes);
app.use("/api/threads-dm", threadsDmRoutes);
app.use("/api/post-words", postWordRoutes);
app.use("/api/stats", statsRoutes);
app.use("/api/scheduler", schedulerRoutes);
app.use("/api/telegram", telegramRoutes);
app.use("/api/android", androidRoutes);
app.use("/api/registrations", registrationRoutes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
