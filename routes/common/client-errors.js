"use strict";

/**
 * Помилки JavaScript у браузері користувачів → журнал помилок системи (модуль "browser") і, якщо задано, Sentry.
 * Не більше 30 записів на користувача за хвилину; однакові помилки групуються в журналі.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");

const hits = new Map();
const cut = (v, n) => String(v == null ? "" : v).slice(0, n);

router.post("/api/client-errors/", auth.isAuthenticated, (req, res) => {
	const uid = req.user.userId || req.user.id;
	const now = Date.now();
	const h = hits.get(uid) || { at: now, n: 0 };
	if (now - h.at > 60000) Object.assign(h, { at: now, n: 0 });
	h.n++;
	hits.set(uid, h);
	if (hits.size > 5000) hits.clear();
	if (h.n > 30) return res.status(204).end();
	const b = req.body || {};
	const err = new Error(cut(b.message, 500) || "Script error");
	err.name = cut(b.type, 80) || "BrowserError";
	err.stack = `${err.name}: ${err.message}\n${cut(b.stack, 4000)}`;
	logging.error({ module: "browser", err, page: cut(b.page, 300), source: cut(b.source, 300), line: Number(b.line) || undefined, ua: cut(req.get("user-agent"), 200), user: uid }, "browser: " + err.message);
	res.status(204).end();
});

module.exports = router;
