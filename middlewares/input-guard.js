"use strict";
/**
 * Базовий захист вхідних даних для ВСІХ маршрутів (до схем конкретних маршрутів у /validator):
 *  - ключі __proto__ / constructor / prototype заборонені на будь-якій глибині (prototype pollution);
 *  - тіло: глибина ≤ INPUT_MAX_DEPTH (20), вузлів ≤ INPUT_MAX_NODES (50000), ключ ≤ 200 символів;
 *  - query: лише рядки або масиви рядків (≤ 200 елементів), без вкладених об'єктів, ключ ≤ 100 символів;
 * Порушення → 400 { status: "error", code: "validation" } і запис у журнал (security / input_rejected).
 */
const logging = require("../logging/logging");

const MAX_DEPTH = Number(process.env.INPUT_MAX_DEPTH) || 20;
const MAX_NODES = Number(process.env.INPUT_MAX_NODES) || 50000;
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function scan(root) {
	let nodes = 0;
	const stack = [[root, 0]];
	while (stack.length) {
		const [v, d] = stack.pop();
		if (++nodes > MAX_NODES) return "too_large";
		if (v === null || typeof v !== "object") {
			if (typeof v === "string" && v.indexOf("\u0000") !== -1) return "null_byte";
			continue;
		}
		if (d > MAX_DEPTH) return "too_deep";
		if (Array.isArray(v)) {
			for (let i = 0; i < v.length; i++) stack.push([v[i], d + 1]);
			continue;
		}
		for (const k of Object.keys(v)) {
			if (BAD_KEYS.has(k) || k.length > 200) return "bad_key";
			stack.push([v[k], d + 1]);
		}
	}
	return null;
}

function scanQuery(q) {
	if (!q || typeof q !== "object") return null;
	for (const k of Object.keys(q)) {
		if (BAD_KEYS.has(k) || k.length > 100) return "bad_key";
		const v = q[k];
		if (typeof v === "string") {
			if (v.indexOf("\u0000") !== -1) return "null_byte";
			continue;
		}
		if (Array.isArray(v) && v.length <= 200 && v.every((x) => typeof x === "string" && x.indexOf("\u0000") === -1)) continue;
		return "query_shape";
	}
	return null;
}

function reject(req, res, where, reason) {
	logging.warn({ module: "security", event: "input_rejected", where, reason, path: String(req.originalUrl || "").split("?")[0].slice(0, 300), ip: req.ip }, "input rejected");
	return res.status(400).json({
		status: "error",
		code: "validation",
		message: typeof req.__ === "function" ? req.__("validation.invalid") : "Invalid request",
		errors: [{ in: where, rule: reason }],
	});
}

/**
 * Форми з jQuery ($.post з масивами й об'єктами) шлють "ids[]=1&ids[]=2" і "f[name]=x".
 * Парсер Express (extended: false) лишає такі ключі як є; тут вони стають масивом і об'єктом одного рівня.
 * Глибша вкладеність не розбирається (лишається пласким ключем) — так немає ні prototype pollution, ні вибуху розміру.
 */
function unflattenForm(body) {
	for (const key of Object.keys(body)) {
		let m = /^([A-Za-z0-9_-]{1,100})\[\]$/.exec(key);
		if (m && !BAD_KEYS.has(m[1])) {
			const v = body[key];
			delete body[key];
			body[m[1]] = (Array.isArray(body[m[1]]) ? body[m[1]] : []).concat(v);
			continue;
		}
		m = /^([A-Za-z0-9_-]{1,100})\[([A-Za-z0-9_-]{1,100})\]$/.exec(key);
		if (m && !BAD_KEYS.has(m[1]) && !BAD_KEYS.has(m[2])) {
			const v = body[key];
			delete body[key];
			const o = body[m[1]] && typeof body[m[1]] === "object" && !Array.isArray(body[m[1]]) ? body[m[1]] : {};
			o[m[2]] = v;
			body[m[1]] = o;
		}
	}
}

function inputGuard(req, res, next) {
	const q = scanQuery(req.query);
	if (q) return reject(req, res, "query", q);
	if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) && req.is("application/x-www-form-urlencoded")) unflattenForm(req.body);
	if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
		const b = scan(req.body);
		if (b) return reject(req, res, "body", b);
	}
	next();
}

module.exports = inputGuard;
module.exports.scan = scan;
