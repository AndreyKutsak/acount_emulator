const runtimeConfig = require("../services/runtimeConfig");

// Поки застосунок не отримав дійсну конфігурацію, доступний лише екран активації:
// решта запитів відхиляється. Фронтенд за кодом activation_required показує його.
module.exports = function requireReady(req, res, next) {
  const s = runtimeConfig.get().snapshot();
  if (s.ready) return next();
  res.status(403).json({ code: "activation_required", message: s.message, config: s });
};
