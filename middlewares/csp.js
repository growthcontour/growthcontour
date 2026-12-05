"use strict";

/**
 * Content-Security-Policy з nonce.
 *
 * Кожна відповідь отримує випадковий nonce (res.locals.cspNonce). Він автоматично додається:
 *   - до кожного <script> у шаблонах EJS (підміна завантажувача файлів EJS — лише текст самих шаблонів, не дані користувачів);
 *   - до <script> у HTML, який повертають хуки модулів (core/modules/modules-manager.js → withNonce).
 *
 * Режими (CSP_MODE у .env):
 *   report  (типово) — діє колишня політика з 'unsafe-inline', а сувора політика з nonce надсилається як
 *                     Content-Security-Policy-Report-Only: браузер нічого не блокує, лише повідомляє про порушення
 *                     на /csp-report/ (журнал, модуль "csp"). Так видно, що ще треба виправити, без ризику для роботи.
 *   strict           — сувора політика діє: вбудовані скрипти без nonce і обробники onclick="…" блокуються.
 *   off              — лише колишня політика, без звітів.
 */
const crypto = require("crypto");
const logging = require("../logging/logging");

const MODE = ["report", "strict", "off"].includes(String(process.env.CSP_MODE || "").toLowerCase()) ? String(process.env.CSP_MODE).toLowerCase() : "report";
const REPORT_PATH = "/csp-report/";
const CDN = ["https://cdn.jsdelivr.net", "https://code.jquery.com", "https://unpkg.com", "https://cdnjs.cloudflare.com"];

function directives(nonce, strict) {
	const d = {
		"default-src": ["'self'"],
		"script-src": ["'self'", ...CDN, strict ? `'nonce-${nonce}'` : "'unsafe-inline'"],
		// Атрибути style="…" використовуються всюди — стилі лишаються з 'unsafe-inline'
		"style-src": ["'self'", "https://cdn.jsdelivr.net", "https://cdnjs.cloudflare.com", "https://unpkg.com", "https://fonts.googleapis.com", "'unsafe-inline'"],
		"font-src": ["'self'", "https://cdnjs.cloudflare.com", "https://fonts.gstatic.com", "data:"],
		// https: — листи розсилки містять картинки з будь-яких доменів (прев'ю / редактор)
		"img-src": ["'self'", "data:", "blob:", "https:"],
		"media-src": ["'self'", "blob:"],
		"connect-src": ["'self'", "ws:", "wss:", ...CDN],
		"frame-src": ["'self'", "blob:", "https://www.youtube.com", "https://www.youtube-nocookie.com", "https://player.vimeo.com"],
		"object-src": ["'none'"],
		"base-uri": ["'self'"],
		"frame-ancestors": ["'self'"],
	};
	if (strict) d["script-src-attr"] = ["'none'"];
	return d;
}

const serialize = (d) =>
	Object.entries(d)
		.map(([k, v]) => `${k} ${v.join(" ")}`)
		.join("; ");

/** Middleware: nonce і заголовки */
function middleware(req, res, next) {
	const nonce = crypto.randomBytes(16).toString("base64");
	res.locals.cspNonce = nonce;
	if (MODE === "strict") {
		res.setHeader("Content-Security-Policy", serialize(directives(nonce, true)) + `; report-uri ${REPORT_PATH}`);
	} else {
		res.setHeader("Content-Security-Policy", serialize(directives(nonce, false)));
		if (MODE === "report") res.setHeader("Content-Security-Policy-Report-Only", serialize(directives(nonce, true)) + `; report-uri ${REPORT_PATH}`);
	}
	// Маршрут ставить власну політику (файли, frame.html веб-чату, Mini App) — звіт за загальною політикою там не потрібен
	const setHeader = res.setHeader;
	res.setHeader = function (name, value) {
		if (String(name).toLowerCase() === "content-security-policy") this.removeHeader("Content-Security-Policy-Report-Only");
		return setHeader.call(this, name, value);
	};
	next();
}

/** nonce до кожного <script> без нього (HTML від хуків модулів) */
function withNonce(html, nonce) {
	if (!html || !nonce) return html;
	return String(html).replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (m, attrs, body) => (/\bnonce\s*=/i.test(attrs) ? m : `<script nonce="${nonce}"${attrs}>${body}</script>`));
}

/**
 * Шаблони EJS: <script …> → <script nonce="<%= … %>" …>. Змінюється лише текст файлів шаблонів під час
 * завантаження (кешується разом зі скомпільованим шаблоном), тож у дані користувачів nonce не потрапляє.
 * Теги всередині <% … %> (рядки в коді шаблону) не змінюються.
 */
function installEjs(ejs) {
	if (!ejs || typeof ejs.fileLoader !== "function") {
		logging.warn({ module: "csp" }, "EJS fileLoader is not available — nonce is not added to template scripts, use CSP_MODE=report");
		return false;
	}
	const read = ejs.fileLoader;
	ejs.fileLoader = function (file) {
		const src = read.apply(this, arguments).toString();
		return /\.ejs$/i.test(String(file)) ? nonceTemplate(src) : src;
	};
	return true;
}

/**
 * Лише відкривальні теги елементів <script> верхнього рівня: вміст скриптів (рядки на кшталт "<script>" у коді)
 * і теги EJS не змінюються. Теги EJS на час розбору замінюються маркерами без "<" і ">".
 */
function nonceTemplate(src) {
	const tags = [];
	const masked = src.replace(/<%[\s\S]*?%>/g, (t) => "\u0000" + (tags.push(t) - 1) + "\u0000");
	const out = masked.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (m, attrs, body) => {
		if (/\bnonce\s*=/i.test(attrs)) return m;
		return '<script nonce="<%= locals.cspNonce || \'\' %>"' + attrs + ">" + body + "</script>";
	});
	return out.replace(/\u0000(\d+)\u0000/g, (x, i) => tags[+i]);
}

/* ─── Звіти браузера про порушення ─── */

const seen = new Map();
const MAX_SEEN = 2000;
function reportHandler(req, res) {
	res.status(204).end();
	let body = req.body;
	if (Buffer.isBuffer(body)) body = body.toString("utf8");
	if (typeof body === "string") {
		try {
			body = JSON.parse(body);
		} catch {
			return;
		}
	}
	const list = Array.isArray(body) ? body.map((x) => x && x.body) : [body && (body["csp-report"] || body)];
	for (const r of list) {
		if (!r) continue;
		const directive = String(r["violated-directive"] || r.effectiveDirective || r["effective-directive"] || "").slice(0, 60);
		const blocked = String(r["blocked-uri"] || r.blockedURL || "").slice(0, 200);
		const page = String(r["document-uri"] || r.documentURL || "").replace(/[?#].*$/, "").slice(0, 200);
		const line = r["line-number"] || r.lineNumber || "";
		const sample = String(r["script-sample"] || r.sample || "").slice(0, 120);
		// Одне й те саме порушення — один запис на добу
		const key = [directive, blocked, page, line].join("|");
		const now = Date.now();
		if (seen.has(key) && now - seen.get(key) < 864e5) continue;
		if (seen.size > MAX_SEEN) seen.clear();
		seen.set(key, now);
		logging.warn({ module: "csp", directive, blocked, page, line, sample }, "CSP violation");
	}
}

module.exports = { MODE, REPORT_PATH, middleware, withNonce, installEjs, reportHandler };
