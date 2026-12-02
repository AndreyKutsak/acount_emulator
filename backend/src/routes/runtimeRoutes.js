const express = require("express");
const runtimeConfig = require("../services/runtimeConfig");

const router = express.Router();
router.use(express.json());

// Поточна конфігурація: чи готовий застосунок, до якої дати, причина, якщо ні.
router.get("/state", (req, res) => res.json(runtimeConfig.get().snapshot()));

router.post("/activate", async (req, res, next) => {
  try {
    const s = await runtimeConfig.get().activate(req.body?.login, req.body?.password);
    res.status(s.ready ? 200 : 401).json(s);
  } catch (err) {
    next(err);
  }
});

// Позачергове звірення із джерелом - не чекаючи планового.
router.post("/sync", async (req, res, next) => {
  try {
    res.json(await runtimeConfig.get().refresh());
  } catch (err) {
    next(err);
  }
});

router.post("/reset", (req, res) => res.json(runtimeConfig.get().reset()));

module.exports = router;
