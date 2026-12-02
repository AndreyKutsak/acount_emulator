const express = require("express");
const c = require("../controllers/registrationController");

const router = express.Router();

router.route("/").get(c.list).post(c.create);
router.post("/start", c.start);
router.route("/:id").put(c.update).delete(c.remove);
router.post("/:id/code", c.submitCode);
router.post("/:id/cancel", c.cancel);
router.patch("/:id/status", c.setStatus);

module.exports = router;
