"use strict";

/**
 * Майстер початку роботи організації (Облік → Початок роботи): що ще налаштувати, щоб вести облік.
 *
 * Стан кроку визначається за даними системи, а не за позначками: done — зроблено, todo — потрібно, warn — зроблено не повністю.
 * Необов'язковий крок людина може пропустити з поясненням: <prefix>accounting_start_skips (skipped, доки крок не виконано).
 * Прості кроки виконуються тут же (run): пакет країни, книга з планом рахунків і правилами, фінансовий рік, рахунки закриття.
 * Решта відкриває свою сторінку.
 *
 * Кроки країни: sdk.start.registerSteps("UA", async (org) => [{ code, status, name (ключ локалі), vars, hint, url, optional }]).
 * Рахунки закриття місяця для плану: sdk.start.registerClosing(chart, { account_fx_gain, … }).
 *
 * Права: settings.organizations або accounting.periods (view); виконання і пропуск — accounting.periods (edit);
 * дія кроку вимагає ще права на свій розділ.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const auth = require("../authorization/authorization");

const P = config.get("configDatabase").prefix;
const t = (name) => `\`${P}${name}\``;
const S = t("accounting_start_skips");
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const today = () => require("../finance/settlements").today();
const me = (req) => (req && req.user ? Number(req.user.userId || req.user.id) || null : null);

const COUNTRY = new Map();
const CLOSING = new Map([["generic_ifrs", { account_fx_gain: "4110", account_fx_loss: "7020", account_result: "3200", account_retained: "3100" }]]);
function registerSteps(country, fn) {
	if (!/^[A-Z]{2}$/.test(country) || typeof fn !== "function") throw new Error("start.registerSteps: country, fn");
	COUNTRY.set(country, fn);
}
const registerClosing = (chartCode, accounts) => CLOSING.set(chartCode, accounts);

let schema = null;
function ready() {
	if (!schema)
		schema = pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${S} (
			  id_organization INT UNSIGNED NOT NULL,
			  step VARCHAR(48) NOT NULL,
			  note VARCHAR(255) NOT NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id_organization, step)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Початок роботи: пропущені кроки'`
			)
			.catch((e) => {
				schema = null;
				throw e;
			});
	return schema;
}

async function orgOf(req, id) {
	const own = req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
	if (own && !own.includes(Number(id))) throw httpErr(403, "start.e.forbidden");
	const o = await require("../organizations/organizations").get(Number(id));
	return { ...o, id: Number(o.id), country: String(o.country || "").toUpperCase() };
}
const count = async (sql, params) => Number((await pool.query(sql, params))[0][0].n) || 0;

/* ═══ Кроки ═══ */
/** ctx: org, ledger (основна книга з планом або null), chart (код плану) */
const STEPS = [
	{
		code: "requisites", url: () => "/settings/organizations/", page: "settings.organizations",
		async check({ org }) {
			const lack = [["name", org.name_full], ["code", org.identifiers.length], ["address", org.address_legal], ["bank", org.banks.some((b) => Number(b.active) !== 0)]].filter(([, v]) => !v).map(([k]) => k);
			return lack.length ? { status: lack.includes("name") || lack.includes("code") ? "todo" : "warn", lack } : { status: "done" };
		},
	},
	{
		code: "people", url: () => "/settings/organizations/", page: "settings.organizations",
		async check({ org }) {
			const r = await require("../organizations/organizations").responsiblesOn(org.id, today());
			// Підприємець відповідає сам
			const lack = (org.entity_type === "sole_proprietor" ? [] : ["director", "chief_accountant"]).filter((k) => !r[k]);
			return { status: !lack.length ? "done" : lack.includes("director") ? "todo" : "warn", lack };
		},
	},
	{
		code: "pack", url: () => "/finance/packs/", page: "accounting.packs",
		async check({ org }) {
			const list = (await require("./packs").list()).filter((p) => p.country && p.country === org.country && p.loaded);
			if (!list.length) return { status: "done", note: "no_pack" };
			const p = list[0];
			return { status: !p.installed_version ? "todo" : p.update ? "warn" : "done", action: !p.installed_version || p.update ? "pack" : null, vars: { version: p.version, installed: p.installed_version || "—" }, note: p.installed_version && p.update ? "pack_update" : null };
		},
	},
	{
		code: "ledger", url: () => "/finance/periods/", page: "accounting.periods",
		async check({ ledger, chart }) {
			if (!ledger) return { status: "todo", action: "ledger" };
			const n = await count(`SELECT COUNT(*) AS n FROM ${t("accounting_posting_rules")} WHERE id_chart = ? AND is_current = 1 AND active = 1`, [ledger.id_chart]);
			return n ? { status: "done", vars: { chart, n } } : { status: "todo", action: "ledger", note: "no_rules" };
		},
	},
	{
		code: "year", url: () => "/finance/periods/", page: "accounting.periods",
		async check({ org }) {
			const n = await count(`SELECT COUNT(*) AS n FROM ${t("accounting_periods")} WHERE id_organization = ? AND ? BETWEEN date_start AND date_end`, [org.id, today()]);
			return n ? { status: "done" } : { status: "todo", action: "year" };
		},
	},
	{
		code: "policy", url: () => "/finance/policy/", page: "accounting.policy",
		async check({ org }) {
			const p = await require("./policies").at(org.id, today());
			return p.id ? { status: "done", vars: { version: p.version, date: p.date_from }, note: "policy_version" } : { status: "todo" };
		},
	},
	{
		code: "closing", url: () => "/finance/closing/", page: "accounting.closing",
		async check({ org, ledger, chart }) {
			if (!ledger) return { status: "todo", note: "need_ledger" };
			const s = await require("./closing").getSettings(org.id);
			const codes = ["account_fx_gain", "account_fx_loss", "account_result", "account_retained"].map((k) => s[k]);
			const n = await count(`SELECT COUNT(DISTINCT code) AS n FROM ${t("accounting_accounts")} WHERE id_chart = ? AND code IN (?)`, [ledger.id_chart, codes]);
			return n === new Set(codes).size ? { status: "done" } : { status: "todo", action: CLOSING.has(chart) ? "closing" : null };
		},
	},
	{
		code: "money", url: () => "/finance/accounts/", page: "finance.accounts",
		async check({ org }) {
			const n = await count(`SELECT COUNT(*) AS n FROM ${t("money_accounts")} WHERE id_organization = ? AND active = 1 AND type <> 'imprest'`, [org.id]);
			return { status: n ? "done" : "todo", vars: { n }, note: n ? "count" : null };
		},
	},
	{
		code: "warehouses", optional: true, url: () => "/catalog/stock/warehouses/", page: "products.warehouses",
		async check({ org }) {
			const n = (await require("./closing-stock").warehousesOf(org.id)).length;
			return { status: n ? "done" : "todo", vars: { n }, note: n ? "count" : null };
		},
	},
	{
		code: "employees", optional: true, url: () => "/hr/", page: "hr.employees",
		async check({ org }) {
			await require("../hr/db").ready();
			const n = await count(`SELECT COUNT(*) AS n FROM ${t("hr_employments")} WHERE id_organization = ? AND (date_end IS NULL OR date_end >= ?)`, [org.id, today()]);
			return { status: n ? "done" : "todo", vars: { n }, note: n ? "count" : null };
		},
	},
	{
		code: "opening", optional: true, url: (c) => `/finance/opening/?org=${c.org.id}`, page: "accounting.journal",
		async check({ org, ledger }) {
			if (!ledger) return { status: "todo", note: "need_ledger" };
			const [[o]] = await pool.query(`SELECT status, date_start FROM ${t("accounting_opening")} WHERE id_ledger = ?`, [ledger.id]);
			if (!o) return { status: "todo" };
			const date = String(o.date_start).slice(0, 10);
			if (o.status !== "posted") return { status: "warn", note: "opening_draft", vars: { date } };
			const n = await count(`SELECT COUNT(*) AS n FROM ${t("accounting_periods")} WHERE id_organization = ? AND date_end < ? AND status <> 'closed'`, [org.id, date]);
			return n ? { status: "warn", note: "opening_open", vars: { n, date } } : { status: "done", note: "opening_posted", vars: { date } };
		},
	},
	{
		code: "params", optional: true, url: () => "/finance/regulatory/", page: "accounting.params",
		async check({ org }) {
			const { totals } = await require("./regulatory").reviews({ country: org.country });
			const n = Number(totals.never || 0) + Number(totals.changed || 0) + Number(totals.stale || 0);
			return { status: n ? "todo" : "done", vars: { n }, note: n ? "params_left" : null };
		},
	},
	{
		code: "integrity", url: (c) => `/finance/integrity/${c.ledger ? `?ledger=${c.ledger.id}` : ""}`, page: "accounting.journal",
		async check({ ledger }) {
			if (!ledger) return { status: "todo", note: "need_ledger" };
			const l = (await require("./integrity").ledgers(null)).find((x) => x.id === Number(ledger.id));
			if (!l || !l.last) return { status: "todo" };
			return { status: l.last.errors ? "todo" : l.last.warnings ? "warn" : "done", note: l.last.errors || l.last.warnings ? "integrity_found" : null, vars: { errors: l.last.errors, warnings: l.last.warnings } };
		},
	},
];
const CODES = STEPS.map((s) => s.code);
/** Кроки країни стають після книги й року: до закриття місяця */
const COUNTRY_AT = CODES.indexOf("closing");

async function context(req, idOrg) {
	const org = await orgOf(req, idOrg);
	const l = await require("./periods").primaryLedger(org.id);
	const ledger = l && l.id_chart ? l : null;
	const [[c]] = ledger ? await pool.query(`SELECT code FROM ${t("accounting_charts")} WHERE id = ?`, [ledger.id_chart]) : [[null]];
	return { org, ledger, bare: l && !l.id_chart ? l : null, chart: c ? c.code : "" };
}
async function get(req, idOrg) {
	await ready();
	await require("./opening").ready();
	const ctx = await context(req, idOrg);
	const [sk] = await pool.query(`SELECT s.step, s.note, s.date_add, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user FROM ${S} s LEFT JOIN ${t("users")} u ON u.id = s.id_user WHERE s.id_organization = ?`, [ctx.org.id]);
	const skips = new Map(sk.map((x) => [x.step, x]));
	const can = (page) => !page || auth.hasPermission(req, page, "view");
	const view = (s, r, url, page, optional) => {
		const skip = optional && r.status === "todo" ? skips.get(s) : null;
		return { code: s, status: skip ? "skipped" : r.status, optional: !!optional, note: r.note || null, lack: r.lack || [], vars: r.vars || {}, action: r.action || null, url: can(page) ? url : "", skip: skip ? { note: skip.note, user: skip.user || "", date: skip.date_add } : null };
	};
	const one = async (s) => {
		try {
			return view(s.code, await s.check(ctx), s.url(ctx), s.page, s.optional);
		} catch (e) {
			logging.error("[start]", s.code, e);
			return view(s.code, { status: "failed" }, s.url(ctx), s.page, s.optional);
		}
	};
	const rows = await Promise.all(STEPS.map(one));
	const fn = COUNTRY.get(ctx.org.country);
	if (fn) {
		const own = await fn(ctx.org).catch((e) => {
			logging.error("[start]", ctx.org.country, e);
			return [];
		});
		rows.splice(COUNTRY_AT, 0, ...own.map((x) => ({ ...view(x.code, { ...x, note: null }, x.url || "", x.page, x.optional), name: req.__(x.name), hint: x.hint ? req.__(x.hint, x.vars || {}) : "" })));
	}
	const done = rows.filter((r) => ["done", "skipped"].includes(r.status)).length;
	return { organization: { id: ctx.org.id, name: ctx.org.name_short }, rows, done, total: rows.length };
}

/* ═══ Дії ═══ */
const ACTIONS = {
	pack: ["accounting.packs", "edit"],
	ledger: ["accounting.charts", "add"],
	year: ["accounting.periods", "add"],
	closing: ["accounting.closing", "edit"],
};
async function run(req, idOrg, action, lang = "en") {
	await ready();
	const right = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
	if (!right) throw httpErr(400, "start.e.action");
	if (!auth.hasPermission(req, right[0], right[1])) throw httpErr(403, "start.e.forbidden");
	const ctx = await context(req, idOrg);
	const { org } = ctx;
	if (action === "pack") {
		const p = (await require("./packs").list()).find((x) => x.country === org.country && x.loaded);
		if (!p) throw httpErr(404, "start.e.no_pack");
		await require("./packs").install(p.code, me(req));
	} else if (action === "ledger") {
		const charts = require("./charts");
		const periods = require("./periods");
		let idChart = ctx.ledger ? ctx.ledger.id_chart : null;
		if (!idChart) {
			const list = charts.templates(lang);
			const tpl = list.find((x) => x.country && x.country === org.country) || list.find((x) => x.code === "generic_ifrs");
			// План уже встановлено іншою організацією — його налаштування не змінюються
			idChart = (await charts.install(tpl.code, lang, { onlyNew: true })).id;
			const l = ctx.bare;
			if (l) await periods.saveLedger(req, l.id, { name: l.name, id_chart: idChart, currency: l.currency, note: l.note, is_primary: true });
			else await periods.saveLedger(req, null, { id_organization: org.id, code: "main", name: req.__("start.main_ledger"), id_chart: idChart, currency: org.base_currency, is_primary: true });
		}
		await require("./posting").installDefaults(idChart, lang);
	} else if (action === "year") {
		const [y, m] = today().split("-").map(Number);
		await require("./periods").createYear(req, org.id, m >= (Number(org.fiscal_year_start) || 1) ? y : y - 1);
	} else {
		const def = CLOSING.get(ctx.chart);
		if (!def) throw httpErr(409, "start.e.closing");
		const cur = await require("./closing").getSettings(org.id);
		// Додаткові рахунки, які людина вже вказала, лишаються
		const extra = Object.fromEntries(["account_reserve", "account_reserve_expense", "account_stock_diff"].map((k) => [k, cur[k] || def[k] || ""]));
		await require("./closing").saveSettings(req, org.id, { ...def, ...extra });
	}
	return get(req, idOrg);
}
/** Пропустити необов'язковий крок; порожнє пояснення повертає крок */
async function skip(req, b) {
	await ready();
	const { org } = await context(req, b.id_organization);
	const code = String(b.step || "").slice(0, 48);
	const row = (await get(req, org.id)).rows.find((r) => r.code === code);
	if (!row || !row.optional) throw httpErr(400, "start.e.step");
	const note = String(b.note || "").trim().slice(0, 255);
	if (note) await pool.query(`INSERT INTO ${S} (id_organization, step, note, id_user, date_add) VALUES (?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE note = VALUES(note), id_user = VALUES(id_user), date_add = NOW()`, [org.id, code, note, me(req)]);
	else await pool.query(`DELETE FROM ${S} WHERE id_organization = ? AND step = ?`, [org.id, code]);
	return get(req, org.id);
}

module.exports = { CODES, ACTIONS, ready, registerSteps, registerClosing, get, run, skip };
