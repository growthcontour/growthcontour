"use strict";

/**
 * Клієнт API Вчасно.ЕДО v2 ("Інструкція до API Вчасно.ЕДО"): https://edo.vchasno.ua
 *   Authorization: <токен> без "Bearer"; не більше 10 запитів на секунду від компанії (паузу тримає ядро);
 *   помилка — { code, reason, details }; файл — до 15 МБ.
 */
const BASE = "https://edo.vchasno.ua/api/v2";
const MAX_FILE = 15 * 1024 * 1024;
const MAX_ANSWER = 100 * 1024 * 1024;
const MAX_PAGES = 500;
let TIMEOUT = 60000;
const setTimeoutMs = (ms) => (TIMEOUT = Math.max(5000, Number(ms) || 60000));
const fail = (status, key, vars, extra) => Object.assign(new Error("modules.vchasno.e." + key), { status, vars, ...extra });

/** write — запит, що змінює дані: без відповіді невідомо, чи його виконано */
async function call(ctx, method, path, { query, body, form, raw = false, write = false } = {}) {
	await ctx.pace();
	const q = new URLSearchParams();
	for (const [k, v] of Object.entries(query || {})) for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined && x !== null && x !== "") q.append(k, String(x));
	const headers = { Authorization: ctx.cred.token, Accept: raw ? "*/*" : "application/json" };
	if (!form) headers["Content-Type"] = "application/json";
	let res;
	let buf;
	try {
		res = await fetch(`${BASE}${path}${q.size ? `?${q}` : ""}`, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(TIMEOUT), redirect: raw ? "follow" : "error" });
		if (Number(res.headers.get("content-length")) > MAX_ANSWER) throw new Error("too large");
		buf = Buffer.from(await res.arrayBuffer());
	} catch (e) {
		throw fail(502, "network", { msg: (e.cause && e.cause.code) || e.message }, { uncertain: write });
	}
	if (res.ok && raw) return { buffer: buf, type: res.headers.get("content-type") || "", disposition: res.headers.get("content-disposition") || "" };
	let j = null;
	try {
		j = buf.length ? JSON.parse(buf.toString("utf8")) : {};
	} catch (e) {}
	if (res.ok) {
		// Деякі методи відповідають 200 / 201 без JSON
		return j === null ? {} : j;
	}
	const code = String((j && j.code) || "");
	const msg = [(j && (j.reason || j.message)) || `HTTP ${res.status}`, code].filter(Boolean).join(" · ");
	if (code === "login_required" || res.status === 401) throw fail(400, "token", { msg }, { auth: true });
	if (res.status === 403) throw fail(403, "access", { msg });
	if (res.status === 429) throw fail(429, "rate", {});
	if (code === "rate_upload_overlimit") throw fail(402, "limit", {});
	if (res.status >= 500) throw fail(502, "network", { msg }, { uncertain: write });
	throw fail(400, "api", { msg });
}
/** Усі сторінки списку документів */
async function documents(ctx, path, query) {
	const out = [];
	const seen = new Set();
	let cursor = null;
	for (let i = 0; i < MAX_PAGES; i++) {
		const j = await call(ctx, "GET", path, { query: { ...query, cursor } });
		if (!Array.isArray(j.documents)) throw fail(502, "response");
		out.push(...j.documents);
		cursor = j.next_cursor;
		if (!cursor) return out;
		if (seen.has(cursor)) throw fail(502, "response");
		seen.add(cursor);
	}
	throw fail(502, "response");
}

module.exports = { BASE, MAX_FILE, setTimeoutMs, fail, call, documents };
