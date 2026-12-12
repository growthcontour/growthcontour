"use strict";

/**
 * Пересилання помилок у Sentry (необов'язково): задайте SENTRY_DSN у .env — і кожна помилка рівня error / fatal,
 * що потрапляє в журнал помилок системи (сервер і браузер), іде також у Sentry. Без SDK: HTTP-запит до store API.
 *   SENTRY_DSN          — https://<key>@<host>/<project>
 *   SENTRY_ENVIRONMENT  — production (типово) / staging …
 *   SENTRY_RELEASE      — версія (типово — version з package.json)
 * Захист від зливи: однакова помилка — не частіше разу на 5 хв, загалом — не більше 60 подій на хвилину.
 */
const crypto = require("crypto");
const os = require("os");

let dsn = null;
try {
	const raw = String(process.env.SENTRY_DSN || "").trim();
	if (raw) {
		const u = new URL(raw);
		const project = u.pathname.replace(/^\/+|\/+$/g, "").split("/").pop();
		if (u.username && project) dsn = { key: u.username, url: `${u.protocol}//${u.host}${u.pathname.replace(/\/[^/]*\/?$/, "")}/api/${project}/store/` };
	}
} catch (e) {
	process.stderr.write(`[sentry] SENTRY_DSN is invalid: ${e.message}\n`);
}

let release = process.env.SENTRY_RELEASE || "";
if (!release) {
	try {
		release = "growthcontour@" + require("../package.json").version;
	} catch {}
}
const environment = process.env.SENTRY_ENVIRONMENT || "production";

const seen = new Map(); // підпис → час відправки
let windowStart = 0;
let windowCount = 0;

function allowed(sig) {
	const now = Date.now();
	if (now - windowStart > 60000) {
		windowStart = now;
		windowCount = 0;
	}
	if (windowCount >= 60) return false;
	const last = seen.get(sig);
	if (last && now - last < 5 * 60000) return false;
	if (seen.size > 2000) seen.clear();
	seen.set(sig, now);
	windowCount++;
	return true;
}

/** Розбір стеку V8 / браузера у кадри Sentry (найновіший — останній) */
function frames(stack) {
	const out = [];
	for (const line of String(stack || "").split("\n").slice(1, 40)) {
		const m = line.match(/at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/) || line.match(/^(.*)@(.+?):(\d+):(\d+)$/);
		if (m) out.push({ function: (m[1] || "?").trim(), filename: m[2], lineno: Number(m[3]), colno: Number(m[4]), in_app: !/node_modules|node:internal/.test(m[2]) });
	}
	return out.reverse();
}

/** chunk — JSON-рядок запису pino (як у errorStore) */
function push(chunk) {
	if (!dsn) return;
	let o;
	try {
		o = typeof chunk === "string" ? JSON.parse(chunk) : chunk;
	} catch {
		return;
	}
	if (!o || Number(o.level) < 50) return;
	const err = o.err || {};
	const message = String(err.message || o.msg || "error").slice(0, 1000);
	const sig = `${o.module || ""}|${err.type || ""}|${message.slice(0, 200)}`;
	if (!allowed(sig)) return;
	const event = {
		event_id: crypto.randomBytes(16).toString("hex"),
		timestamp: (o.time ? new Date(o.time) : new Date()).toISOString(),
		level: Number(o.level) >= 60 ? "fatal" : "error",
		platform: o.module === "browser" ? "javascript" : "node",
		logger: o.module || "app",
		server_name: o.host || os.hostname(),
		environment,
		release: release || undefined,
		message: { formatted: o.msg && o.msg !== message ? `${o.msg}: ${message}` : message },
		exception: err.stack || err.type ? { values: [{ type: err.type || "Error", value: message, stacktrace: { frames: frames(err.stack) } }] } : undefined,
		tags: { module: o.module || "app" },
		extra: Object.fromEntries(Object.entries(o).filter(([k]) => !["level", "time", "msg", "err", "pid", "hostname", "host"].includes(k)).slice(0, 30)),
	};
	fetch(dsn.url, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${dsn.key}, sentry_client=growthcontour/1.0` },
		body: JSON.stringify(event),
		signal: AbortSignal.timeout(10000),
	}).catch(() => {});
}

module.exports = { push, enabled: () => !!dsn };
