"use strict";

const { rateLimit, ipKeyGenerator, MemoryStore } = require("express-rate-limit");
const jwt = require("jsonwebtoken");
const cfgJWT = require("../config/config").get("configJWT");

/**
 * Спільне сховище лічильників для кількох процесів (pm2 cluster): Redis, якщо він доступний
 * (той самий, що для Socket.IO — core/cluster.js), інакше — пам'ять процесу, як і раніше.
 * Без цього в режимі кількох процесів кожен процес рахує окремо і ліміт фактично множиться.
 */
class SharedStore {
	constructor(name) {
		this.prefix = `gc:rl:${name}:`;
		this.localKeys = false;
		this.mem = new MemoryStore();
	}
	init(options) {
		this.windowMs = options.windowMs;
		this.mem.init(options);
	}
	async client() {
		try {
			const r = await require("../core/cluster").redis();
			return r ? r.pub : null;
		} catch {
			return null;
		}
	}
	async get(key) {
		const r = await this.client();
		if (!r) return this.mem.get(key);
		const [[, hits], [, ttl]] = await r.multi().get(this.prefix + key).pttl(this.prefix + key).exec();
		return hits === null ? undefined : { totalHits: Number(hits), resetTime: new Date(Date.now() + Math.max(0, ttl)) };
	}
	async increment(key) {
		const r = await this.client();
		if (!r) return this.mem.increment(key);
		const k = this.prefix + key;
		const [[, hits], [, ttl]] = await r.multi().incr(k).pttl(k).exec();
		let left = Number(ttl);
		if (left < 0) {
			await r.pexpire(k, this.windowMs);
			left = this.windowMs;
		}
		return { totalHits: Number(hits), resetTime: new Date(Date.now() + left) };
	}
	async decrement(key) {
		const r = await this.client();
		if (!r) return this.mem.decrement(key);
		await r.decr(this.prefix + key);
	}
	async resetKey(key) {
		const r = await this.client();
		if (!r) return this.mem.resetKey(key);
		await r.del(this.prefix + key);
	}
}
const shared = (name) => new SharedStore(name);

function isAuthenticated(req) {
	try {
		const token = req.cookies && req.cookies.access_token;
		if (!token) return false;
		jwt.verify(token, cfgJWT.jwt.jwt_secret);
		return true;
	} catch {
		return false;
	}
}

const EXCLUDED_PREFIXES = [
	"/api/contact-center/webhook/",
	"/viber/webhook/",
	"/api/integrations/v1/sync/",
	"/api/orders/abandoned-cart/receive/",
	"/api/orders/abandoned-cart/recover/",
	// Публічний API — власний ліміт на ключ (routes/api/v1.js)
	"/api/v1/",
	"/chat/",
];

const extraFromEnv = (process.env.RATE_LIMIT_EXCLUDE || "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);

const ALL_EXCLUDED = EXCLUDED_PREFIXES.concat(extraFromEnv);

function isExcludedPath(p) {
	return ALL_EXCLUDED.some(
		(prefix) => p === prefix || p.startsWith(prefix) || p === prefix.replace(/\/$/, "")
	);
}

function shouldSkip(req) {
	if (isExcludedPath(req.path)) return true;
	const url = req.originalUrl ? req.originalUrl.split("?")[0] : "";
	return url !== "" && isExcludedPath(url);
}

const GUEST_MAX = Number(process.env.RATE_LIMIT_MAX) || 300;
const AUTH_MAX = Number(process.env.RATE_LIMIT_MAX_AUTH) || 3000;

const globalApiLimiter = rateLimit({
	store: shared("globalApiLimiter"),
	windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
	limit: (req, res) => (isAuthenticated(req) ? AUTH_MAX : GUEST_MAX),
	standardHeaders: "draft-7",
	legacyHeaders: false,
	keyGenerator: (req) => {
		if (isAuthenticated(req)) {
			try {
				const decoded = jwt.verify(req.cookies.access_token, cfgJWT.jwt.jwt_secret);
				return `auth:${decoded.id || decoded.sub || decoded.uid || ipKeyGenerator(req.ip)}`;
			} catch {
				/* unreachable */
			}
		}
		return `guest:${ipKeyGenerator(req.ip)}`;
	},
	skip: shouldSkip,
	message: { status: "error", message: "Too many requests. Try again later." },
});

const inviteAcceptLimiter = rateLimit({
	store: shared("inviteAcceptLimiter"),
	windowMs: 15 * 60 * 1000,
	max: 20,
	standardHeaders: true,
	legacyHeaders: false,
	message: { status: "error", message: "Too many attempts. Try again later." },
});

const invitePageLimiter = rateLimit({
	store: shared("invitePageLimiter"),
	windowMs: 15 * 60 * 1000,
	max: 60,
	standardHeaders: true,
	legacyHeaders: false,
});

const resendInviteLimiter = rateLimit({
	store: shared("resendInviteLimiter"),
	windowMs: 60 * 60 * 1000,
	max: 10,
	standardHeaders: true,
	legacyHeaders: false,
	message: { status: "error", message: "Too many invites sent. Try again later." },
});

/**
 * Важкі запити (дані віджетів дашбордів, звіти, пошук): окремий ліміт на користувача поверх загального.
 * HEAVY_RATE_LIMIT_MAX у .env — запитів за хвилину (типово 120).
 */
const heavyApiLimiter = rateLimit({
	store: shared("heavyApiLimiter"),
	windowMs: 60 * 1000,
	limit: Number(process.env.HEAVY_RATE_LIMIT_MAX) || 120,
	standardHeaders: "draft-7",
	legacyHeaders: false,
	keyGenerator: (req) => (req.user && req.user.id ? `u:${req.user.id}` : `ip:${ipKeyGenerator(req.ip)}`),
	message: { status: "error", message: "Too many requests. Try again later." },
});

/**
 * Модуль виключає свої публічні шляхи із загального ліміту (вебхуки, вітрини), коли має власний ліміт
 * на справжнього користувача: загальний ліміт рахує за IP, а покупці мобільних операторів ділять одну IP (CGNAT).
 * @param {string} prefix — початок шляху, напр. "/api/module/<name>/webhook/"
 */
function excludePath(prefix) {
	const p = String(prefix || "");
	if (p.startsWith("/") && !ALL_EXCLUDED.includes(p)) ALL_EXCLUDED.push(p);
}

module.exports = {
	excludePath,
	shared,
	heavyApiLimiter,
	inviteAcceptLimiter,
	invitePageLimiter,
	resendInviteLimiter,
	globalApiLimiter,
};