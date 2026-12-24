"use strict";

/**
 * monobank для ФОП і компаній як банк ядра (інтерфейс — controllers/finance/bank-api.js): виписки рахунків.
 * Токен — персональний (api.monobank.ua), не токен еквайрингу з налаштувань модуля.
 *
 * Обмеження банку: один запит на 60 секунд, виписка — до 31 доби, не більше 500 операцій (далі — той самий період
 * до часу останньої отриманої). Суми — у копійках. Операції з холдом чекають списання і не завантажуються.
 * Створювати платежі це API не вміє: платіжні інструкції для monobank вивантажуються файлом.
 */
const { D } = require("../../../helpers/money");
const { TZ } = require("../../../core/timezone");
const { httpErr, CCY_ISO } = require("./common");
const api = require("./api");

const PAGE = 500;
const MAX_PAGES = 200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let RETRY_MS = 61000;

/** Дата події в поясі бізнесу і початок доби в секундах */
const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const dayOf = (sec) => dayFmt.format(new Date(sec * 1000));
const clock = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
function startOf(day) {
	const utc = Date.parse(`${day}T00:00:00Z`);
	const offset = (t) => {
		const p = Object.fromEntries(clock.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
		return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
	};
	// Другий крок — для днів переходу на літній / зимовий час
	const t = utc - offset(utc);
	return Math.floor((utc - offset(t)) / 1000);
}
const nextDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

async function get(ctx, path) {
	for (let i = 0; ; i++) {
		await ctx.pace();
		try {
			return await api.call(ctx.cred.token, "GET", path);
		} catch (e) {
			if (e.message === "modules.monobank.e.token") e.auth = true;
			if (e.status !== 429) throw e;
			if (i) throw Object.assign(e, { soft: true });
			await sleep(RETRY_MS); // токен міг використати інший застосунок
		}
	}
}

async function accounts(ctx) {
	const me = await get(ctx, "/personal/client-info");
	const out = [];
	const add = (a, name) => {
		const currency = CCY_ISO[a.currencyCode];
		if (currency) out.push({ remote_id: String(a.id), iban: a.iban || "", currency, name: name || "", balance: D(a.balance || 0).div(100).toFixed(2) });
	};
	// Лише рахунки бізнесу: власні картки людини до обліку не належать
	for (const a of me.accounts || []) if (a.type === "fop") add(a, me.name);
	for (const c of me.managedClients || []) for (const a of c.accounts || []) add(a, c.name);
	if (!out.length) throw httpErr(400, "modules.monobank.e.no_fop");
	return out;
}

function toLine(r, currency) {
	const purpose = [r.comment, r.description].map((x) => String(x || "").replace(/\s+/g, " ").trim()).filter((x, i, a) => x && a.indexOf(x) === i).join(" · ");
	return { ext_id: String(r.id), date: dayOf(r.time), amount: D(r.amount).div(100).toString(), currency, name: r.counterName || null, account: r.counterIban || null, code: r.counterEdrpou || null, purpose: purpose || null, ref: r.receiptId || null, pay_ref: null };
}

async function statement(ctx, { remote_id, currency, from, to }) {
	const start = startOf(from);
	let end = Math.min(startOf(nextDay(to)) - 1, Math.floor(Date.now() / 1000));
	const seen = new Map();
	for (let i = 0; ; i++) {
		const rows = await get(ctx, `/personal/statement/${encodeURIComponent(remote_id)}/${start}/${end}`);
		if (!Array.isArray(rows)) throw httpErr(502, "modules.monobank.e.bad_response", { code: 200 });
		const before = seen.size;
		for (const r of rows) if (!seen.has(r.id)) seen.set(r.id, r);
		if (rows.length < PAGE) break;
		// 500 операцій за одну секунду або банк не рухається далі: неповну виписку не приймаємо
		if (seen.size === before || i >= MAX_PAGES) throw httpErr(502, "modules.monobank.e.bad_response", { code: 200 });
		end = Math.min(...rows.map((r) => r.time));
	}
	// Від новіших до старіших, як віддає банк
	const all = [...seen.values()];
	const hold = all.some((r) => r.hold);
	const [newest, oldest] = [all[0], all[all.length - 1]];
	return {
		lines: all.filter((r) => !r.hold && Number(r.amount)).map((r) => toLine(r, currency)).reverse(),
		// Холд уже зменшив залишок, але операції ще немає — звіряти нема з чим
		opening: oldest && !hold ? D(oldest.balance).minus(oldest.amount).div(100).toFixed(4) : null,
		// Операцій не було — залишок той самий, що й раніше (undefined)
		closing: hold ? null : newest ? D(newest.balance).div(100).toFixed(4) : undefined,
		reversed: [],
	};
}

module.exports = {
	title: "monobank",
	url: "https://api.monobank.ua/",
	help: "modules.monobank.bank.help",
	fields: [{ key: "token", label: "modules.monobank.bank.token", secret: true, required: true }],
	pace: 61000,
	overlap: 10,
	accounts,
	statement,
	startOf,
	dayOf,
	setRetryMs: (ms) => (RETRY_MS = ms),
};
