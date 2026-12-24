const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { search } = require("../../controllers/common/search");

// Глобальний пошук (Ctrl+K)
router.post("/api/search/global/", auth.isAuthenticated, async (req, res) => {
	try {
		const out = await search((req.body || {}).q, { idLang: req.user.id_lang, can: (perm) => auth.hasPermission(req, perm, "view"), ordersScope: require("../../controllers/orders/access").scope(req, "o") });
		res.json({ ok: true, ...out });
	} catch (e) {
		logging.error(e);
		res.status(500).json({ ok: false, error: req.__("header.search.error") });
	}
});

module.exports = router;
