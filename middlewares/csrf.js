"use strict";

/**
 * Захист від CSRF для запитів, автентифікованих cookie (access_token / refresh_token).
 *
 * Модель: Fetch Metadata + Origin (рекомендація OWASP), без токенів у формах:
 *   - безпечні методи (GET, HEAD, OPTIONS) не змінюють дані — пропускаються;
 *   - запит без cookie авторизації (сайти-інтеграції, вебхуки, віджет вебчату, публічне API з ключем) — пропускається:
 *     такі запити автентифікуються ключем або підписом, а не cookie, тож підробити їх від імені користувача неможливо;
 *   - запит із cookie авторизації: Sec-Fetch-Site має бути same-origin або none (адресний рядок, закладки);
 *     якщо браузер не надсилає Sec-Fetch-Site — Origin (або Referer) має збігатися з адресою системи.
 * Cookie авторизації вже мають SameSite=Strict — це другий, незалежний рівень захисту.
 *
 * Відмова: 403 { status: "error", code: "csrf" }, запис у журналі застосунку й у журналі безпеки (подія csrf_blocked).
 */
const logging = require("../logging/logging");
const recent = new Map();

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
const AUTH_COOKIES = ["access_token", "refresh_token"];

/** Адреса системи: APP_URL / BASE_URL з .env, інакше — хост запиту за довіреним проксі */
function selfOrigins(req) {
	const list = [];
	for (const v of [process.env.APP_URL, process.env.BASE_URL, process.env.SITE_URL]) {
		if (!v) continue;
		try {
			list.push(new URL(v).origin);
		} catch {
			/* некоректна адреса в .env — ігноруємо */
		}
	}
	const host = req.get("host");
	if (host) list.push(`${req.protocol}://${host}`);
	return list;
}

function originOf(value) {
	if (!value || typeof value !== "string") return null;
	try {
		return new URL(value).origin;
	} catch {
		return null;
	}
}

function reject(req, res, reason) {
	logging.warn({ module: "security", event: "csrf_blocked", reason, method: req.method, path: req.path, ip: req.ip, origin: req.get("origin") || "", site: req.get("sec-fetch-site") || "" }, "CSRF: request blocked");
	// Журнал безпеки: не частіше одного запису на IP за хвилину (щоб потік таких запитів не заповнював базу)
	const ip = String(req.ip || "");
	if (Date.now() - (recent.get(ip) || 0) > 60e3) {
		recent.set(ip, Date.now());
		if (recent.size > 5000) recent.clear();
		require("../controllers/security/log").record(null, "csrf_blocked", { reason, method: req.method, path: String(req.path).slice(0, 200), origin: String(req.get("origin") || "").slice(0, 200) }, { id_user: null, ip: ip.replace(/^::ffff:/, ""), ua: String(req.get("user-agent") || "") }).catch(() => {});
	}
	if (req.path.startsWith("/api/") || req.xhr || String(req.get("accept") || "").includes("application/json")) {
		return res.status(403).json({ status: "error", code: "csrf", message: req.__ ? req.__("security.csrf_blocked") : "Request blocked" });
	}
	return res.status(403).send(req.__ ? req.__("security.csrf_blocked") : "Request blocked");
}

function csrf(req, res, next) {
	if (SAFE.has(req.method)) return next();
	const cookies = req.cookies || {};
	if (!AUTH_COOKIES.some((c) => cookies[c])) return next();

	const site = String(req.get("sec-fetch-site") || "").toLowerCase();
	if (site) {
		if (site === "same-origin" || site === "none") return next();
		return reject(req, res, "sec-fetch-site:" + site);
	}
	const origin = originOf(req.get("origin")) || originOf(req.get("referer"));
	if (!origin) return reject(req, res, "no-origin");
	if (selfOrigins(req).includes(origin)) return next();
	return reject(req, res, "origin-mismatch");
}

module.exports = csrf;
