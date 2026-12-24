"use strict";

/**
 * Клієнт API "Автоклієнт" ПриватБанку (Приват24 для бізнесу): https://acp.privatbank.ua/api
 *   заголовки: token, User-Agent, Content-Type із кодуванням (без нього банк відповідає у Windows-1251);
 *   id у рядку запиту — лише для клієнтів групи ПП (без групи — помилка 400); не більше одного запиту на секунду (паузу тримає ядро);
 *   списки — сторінками: exist_next_page, next_page_id → followId;
 *   помилка — { status: "ERROR", code, message, serviceCode, requestId }, буває і з HTTP 200.
 */
const BASE = "https://acp.privatbank.ua/api";
const LIMIT = 100;
const MAX_PAGES = 1000;
let TIMEOUT = 30000;
const setTimeoutMs = (ms) => (TIMEOUT = Math.max(5000, Number(ms) || 30000));

const fail = (status, key, vars, extra) => Object.assign(new Error("modules.privatbank.e." + key), { status, vars, ...extra });

function decode(buf, type) {
	const m = /charset=["']?([\w-]+)/i.exec(type || "");
	const cs = m ? m[1].toLowerCase() : "utf-8";
	try {
		return new TextDecoder(/1251/.test(cs) ? "windows-1251" : cs === "utf8" ? "utf-8" : cs).decode(buf);
	} catch (e) {
		return buf.toString("utf8");
	}
}

/** write — запит, що змінює дані: коли відповіді немає, невідомо, чи банк його виконав (uncertain) */
async function call(ctx, method, path, { query = {}, body, form, write = false } = {}) {
	await ctx.pace();
	const q = new URLSearchParams(Object.entries({ ...query, id: ctx.cred.id }).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString();
	const headers = { token: ctx.cred.token, "User-Agent": "GrowthContour", "Content-Type": "application/json;charset=utf8", Accept: "application/json" };
	// Межу частин multipart ставить fetch
	if (form) delete headers["Content-Type"];
	let res;
	let buf;
	try {
		res = await fetch(`${BASE}${path}${q ? `?${q}` : ""}`, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(TIMEOUT), redirect: "error" });
		buf = Buffer.from(await res.arrayBuffer());
	} catch (e) {
		throw fail(502, "network", { msg: (e.cause && e.cause.code) || e.message }, { uncertain: write });
	}
	if (res.status === 204) return {};
	let j = null;
	try {
		j = JSON.parse(decode(buf, res.headers.get("content-type")));
	} catch (e) {}
	if (res.status === 401 || res.status === 403) throw fail(400, "token", { msg: (j && j.message) || `HTTP ${res.status}` }, { auth: true });
	if (res.status === 429) throw fail(429, "rate", {}, { soft: true });
	if (res.status >= 500) throw fail(502, "network", { msg: (j && j.message) || `HTTP ${res.status}` }, { uncertain: write });
	if (!res.ok || (j && j.status === "ERROR")) throw fail(400, "api", { msg: [(j && j.message) || `HTTP ${res.status}`, j && j.serviceCode].filter(Boolean).join(" · ") });
	if (!j || typeof j !== "object") throw fail(502, "response", {}, { uncertain: write });
	return j;
}

/** Усі сторінки списку key */
async function pages(ctx, path, key, query) {
	const out = [];
	const seen = new Set();
	let follow = null;
	for (let i = 0; i < MAX_PAGES; i++) {
		const j = await call(ctx, "GET", path, { query: { ...query, limit: LIMIT, followId: follow } });
		if (!Array.isArray(j[key])) throw fail(502, "response");
		out.push(...j[key]);
		if (!j.exist_next_page) return out;
		follow = String(j.next_page_id || "");
		// Та сама сторінка вдруге: краще помилка, ніж виписка з пропусками чи без кінця
		if (!follow || seen.has(follow)) throw fail(502, "response");
		seen.add(follow);
	}
	throw fail(502, "response");
}

/** Під час регламентних робіт банк просить не надсилати запитів */
async function assertOpen(ctx) {
	const j = await call(ctx, "GET", "/statements/settings");
	const s = j.settings || j;
	if (s.work_balance === "Y" || (s.phase && s.phase !== "WRK")) throw fail(503, "closed", {}, { soft: true });
}

const transactions = (ctx, acc, startDate, endDate) => pages(ctx, "/statements/transactions", "transactions", { acc, startDate, endDate });
/** Залишки на день; без acc — усіх рахунків, які бачить ключ */
const balances = (ctx, date, acc) => pages(ctx, "/statements/balance", "balances", { acc, startDate: date, endDate: date });

const createPayment = (ctx, body) => call(ctx, "POST", "/proxy/payment/create", { body, write: true });
const getPayment = (ctx, ref) => call(ctx, "GET", "/proxy/payment/get", { query: { ref } });
const deletePayment = (ctx, ref) => call(ctx, "POST", "/proxy/payment/delete", { query: { ref }, write: true });

/** "Електронна звітність": файл за стандартом ДПС або ZIP з назвою основного файлу. remove — замінити раніше завантажений і ще не поданий */
async function uploadReport(ctx, { okpo, name, buffer }) {
	const form = new FormData();
	form.append("file", new Blob([buffer], { type: /\.zip$/i.test(name) ? "application/zip" : "application/xml" }), name);
	form.append("okpo", okpo);
	form.append("duplicate", "remove");
	const j = await call(ctx, "POST", "/proxy/eo/documents/create", { form, write: true });
	const bad = (Array.isArray(j.documents) ? j.documents : []).find((d) => d && d.result === "error");
	if (j.result !== "success" || bad) throw fail(400, "api", { msg: (bad && bad.error_message) || j.error_message || j.message || "error" });
}

module.exports = { uploadReport, BASE, setTimeoutMs, fail, call, assertOpen, transactions, balances, createPayment, getPayment, deletePayment };
