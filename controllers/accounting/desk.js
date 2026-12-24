"use strict";

/**
 * Робочий стіл бухгалтера (/finance/): що потребує уваги, найближчі строки, хід закриття місяців, гроші на рахунках.
 *
 * Стіл нічого не зберігає: кожен блок читає дані свого розділу і показується лише тому, хто має право на цей розділ;
 * організації, рахунки й склади — у межах доступу користувача. Збій одного блоку не приховує інших (failed).
 *
 *   attention — [{ code, level: danger | warning | info, vars, url, organization }]: помилки проведення й оцінки запасів, чернетки,
 *               зміни заднім числом, результат контролю цілісності, рядки виписок, прострочені рахунки, погодження, зарплата,
 *               нормативні зміни;
 *   deadlines — податковий календар: прострочене і найближчі 14 днів;
 *   closing   — перший незакритий місяць кожної організації і стан його кроків;
 *   money     — залишки рахунків грошей і підсумок за валютами.
 * Сигнали країни (signals) завантажуються окремо за кожною організацією: перевірки пакета країни довші за решту.
 *   sdk.desk.registerSignals("UA", async (org) => [{ level, key, vars, url }]) — key: текст локалі модуля.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");
const auth = require("../authorization/authorization");

const P = config.get("configDatabase").prefix;
const t = (name) => `\`${P}${name}\``;
const DAYS = 14;
/** Права розділу "Фінанси" (ті самі, що показують його в меню): досить одного, щоб відкрити стіл */
const PAGES = [
	"finance.money", "finance.accounts", "finance.contracts", "finance.settlements", "finance.bank", "finance.payments", "finance.imprest", "finance.calendar", "finance.pl", "finance.budgets", "finance.bills", "finance.fiscal", "finance.edo", "hr.payroll", "accounting.params", "accounting.charts",
	"accounting.periods", "accounting.journal", "accounting.rules", "accounting.reports", "accounting.taxes", "accounting.inventory", "accounting.policy", "accounting.assets", "accounting.closing", "accounting.statements", "accounting.packs",
];
const LEVELS = { danger: 0, warning: 1, info: 2 };

const pad = (n) => String(n).padStart(2, "0");
const ymd = (v) => (!v ? null : v instanceof Date ? `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}` : String(v).slice(0, 10));
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const today = () => require("../finance/settlements").today();
const can = (req, page, action = "view") => auth.hasPermission(req, page, action);
const allowed = (req) => PAGES.some((p) => can(req, p));

const SIGNALS = new Map(); // країна → fn(org)
function registerSignals(country, fn) {
	if (!/^[A-Z]{2}$/.test(country) || typeof fn !== "function") throw new Error("desk.registerSignals: country, fn");
	SIGNALS.set(country, fn);
}

/** Організації стола: вибрана або всі доступні */
async function orgsOf(req, idOrg) {
	const list = (await require("../organizations/organizations").options(req)).map((o) => ({ ...o, id: Number(o.id) }));
	return idOrg ? list.filter((o) => o.id === Number(idOrg)) : list;
}

/* ═══ Потребує уваги ═══ */
/** Кожне джерело: [право, fn(req, orgs, ids, push)]; push(code, level, vars, url, org) */
const SOURCES = [
	["accounting.rules", async (req, orgs, ids, push) => {
		const [[q]] = await pool.query(`SELECT SUM(status = 'error') AS errors, SUM(status = 'pending' AND date_queued < DATE_SUB(NOW(), INTERVAL 1 HOUR)) AS late FROM ${t("accounting_outbox")}`);
		if (Number(q.errors)) push("posting_errors", "danger", { n: Number(q.errors) }, "/finance/rules/?tab=queue");
		if (Number(q.late)) push("posting_late", "warning", { n: Number(q.late) }, "/finance/rules/?tab=queue");
		const [bd] = await pool.query(`SELECT id_organization, COUNT(*) AS n, SUM(docs) AS docs, MIN(period) AS period FROM ${t("accounting_backdated")} WHERE status = 'open' AND id_organization IN (?) GROUP BY id_organization`, [ids]);
		for (const r of bd) push("backdated", "warning", { n: Number(r.n), docs: Number(r.docs), period: r.period }, "/finance/rules/", r.id_organization);
	}],
	["accounting.inventory", async (req, orgs, ids, push) => {
		const q = await require("./inventory").queueInfo();
		if (q.failed) push("valuation_errors", "danger", { n: q.failed }, "/finance/inventory/");
	}],
	["accounting.journal", async (req, orgs, ids, push) => {
		const [rows] = await pool.query(`SELECT id_organization, status, COUNT(*) AS n FROM ${t("accounting_journal")} WHERE status IN ('draft', 'pending') AND id_organization IN (?) GROUP BY id_organization, status`, [ids]);
		for (const r of rows) push(r.status === "draft" ? "drafts" : "drafts_pending", "warning", { n: Number(r.n) }, "/finance/journal/", r.id_organization);
		for (const l of await require("./integrity").ledgers(req)) {
			if (!ids.includes(l.id_organization) || !l.last) continue;
			const url = `/finance/integrity/?ledger=${l.id}`;
			if (l.last.errors) push("integrity_errors", "danger", { n: l.last.errors, ledger: l.name }, url, l.id_organization);
			else if (l.last.warnings) push("integrity_warnings", "info", { n: l.last.warnings, ledger: l.name }, url, l.id_organization);
		}
	}],
	["finance.bank", async (req, orgs, ids, push) => {
		const ac = require("../authorization/access-scope").clause(req, "accounts", "a.id");
		const [rows] = await pool.query(`SELECT a.id_organization, COUNT(*) AS n, MIN(l.line_date) AS since FROM ${t("bank_statement_lines")} l JOIN ${t("money_accounts")} a ON a.id = l.id_account WHERE l.status = 'new' AND a.id_organization IN (?)${ac.sql} GROUP BY a.id_organization`, [ids, ...ac.params]);
		for (const r of rows) push("bank_lines", "warning", { n: Number(r.n), date: ymd(r.since) }, "/finance/bank/", r.id_organization);
		for (const r of await require("../finance/bank-api").problems(req, ids)) push("bank_api", "danger", { n: r.n }, "/finance/bank/?tab=api", r.id_organization);
	}],
	["finance.bills", async (req, orgs, ids, push) => {
		for (const o of orgs) {
			const r = await require("../purchasing/bills").list(req, { status: "overdue", id_organization: o.id });
			if (r.total) push("bills_overdue", "warning", { n: r.total, amount: r.sums.map((s) => `${s.left} ${s.currency}`).join(", ") }, "/finance/bills/", o.id);
		}
	}],
	["finance.fiscal", async (req, orgs, ids, push) => {
		const f = require("../finance/fiscal");
		if (!f.hasProviders()) return;
		for (const o of orgs) {
			const n = await f.problems(o.id);
			if (n) push("fiscal", "danger", { n }, `/finance/fiscal/?tab=check&org=${o.id}`, o.id);
		}
	}],
	["finance.edo", async (req, orgs, ids, push) => {
		const url = { edo_in: "/finance/edo/?tab=in&state=to_sign", edo_out: "/finance/edo/?tab=out&state=to_sign", edo_fail: "/finance/edo/?tab=api" };
		for (const r of await require("../documents/edo").attention(ids)) push(r.code, r.code === "edo_fail" ? "danger" : "warning", { n: r.n }, url[r.code], r.id_organization);
	}],
	["hr.payroll", async (req, orgs, ids, push) => {
		const day = today();
		const period = addDays(`${day.slice(0, 7)}-01`, -1).slice(0, 7);
		for (const o of orgs) {
			const r = await require("../hr/payroll").closeStep(o.id, period);
			if (r.status === "error") push("payroll", "warning", { period, n: r.vars.n }, "/finance/payroll/", o.id);
		}
	}],
	["accounting.params", async (req, orgs, ids, push) => {
		await require("./regulatory").ready();
		const day = today();
		const countries = [...new Set(orgs.map((o) => String(o.country || "").toUpperCase()).filter(Boolean))];
		if (!countries.length) return;
		const [rows] = await pool.query(`SELECT status, COUNT(*) AS n, MIN(date_effective) AS date FROM ${t("regulatory_changes")} WHERE country IN (?) AND status <> 'rejected' AND ((status = 'published' AND date_effective BETWEEN ? AND ?) OR (status <> 'published' AND date_effective <= ?)) GROUP BY status`, [countries, day, addDays(day, 30), addDays(day, 30)]);
		const soon = rows.find((r) => r.status === "published");
		const open = rows.filter((r) => r.status !== "published");
		if (soon) push("changes_soon", "info", { n: Number(soon.n), date: ymd(soon.date) }, "/finance/regulatory/");
		if (open.length) push("changes_open", "danger", { n: open.reduce((s, r) => s + Number(r.n), 0), date: open.map((r) => ymd(r.date)).sort()[0] }, "/finance/regulatory/");
	}],
	// Погодження чекають конкретної людини, тому окремого права не мають
	[null, async (req, orgs, ids, push) => {
		const r = await require("../approvals/approvals").list(req, { box: "mine" });
		if (r.rows.length) push("approvals", "warning", { n: Math.max(r.rows.length, r.total > 50 ? r.total : 0) }, "/approvals/");
	}],
];
async function attention(req, orgs) {
	const ids = orgs.map((o) => o.id);
	const name = new Map(orgs.map((o) => [o.id, o.name_short]));
	const rows = [];
	let failed = 0;
	const push = (code, level, vars, url, org = null) => rows.push({ code, level, vars, url, organization: org ? name.get(Number(org)) || "" : "" });
	await Promise.all(
		SOURCES.filter(([page]) => !page || can(req, page)).map(([page, fn]) =>
			fn(req, orgs, ids, push).catch((e) => {
				failed++;
				logging.error("[desk]", page || "approvals", e);
			})
		)
	);
	rows.sort((a, b) => LEVELS[a.level] - LEVELS[b.level] || a.code.localeCompare(b.code));
	return { rows, failed };
}

/* ═══ Строки ═══ */
async function deadlines(req, orgs) {
	const day = today();
	const name = new Map(orgs.map((o) => [o.id, o.name_short]));
	const rows = await require("./tax-calendar").upcoming(orgs.map((o) => o.id), addDays(day, DAYS));
	return {
		rows: rows.map((r) => ({
			id: r.id, organization: name.get(r.id_organization) || "", kind: r.kind, status: r.status, date: r.date_due, overdue: r.overdue, soon: r.soon, period: r.period,
			title: r.source === "manual" ? r.title : req.__(r.title, { n: r.qty || "" }), amount: r.kind === "pay" && r.amount_plan !== null ? money.D(r.amount_plan).minus(r.amount_fact).toFixed(2) : null, currency: r.currency,
			url: `/finance/tax-calendar/?org=${r.id_organization}`,
		})),
	};
}

/* ═══ Закриття місяців ═══ */
async function closing(req, orgs) {
	const c = require("./closing");
	const month = today().slice(0, 7);
	const rows = [];
	for (const o of orgs) {
		const l = await require("./periods").primaryLedger(o.id);
		if (!l || !l.id_chart) {
			rows.push({ organization: o.name_short, id_organization: o.id, state: "no_ledger" });
			continue;
		}
		const [open] = await pool.query(`SELECT date_start FROM ${t("accounting_periods")} WHERE id_organization = ? AND status = 'open' AND date_end < ? ORDER BY date_start`, [o.id, `${month}-01`]);
		const [[cur]] = await pool.query(`SELECT id FROM ${t("accounting_periods")} WHERE id_organization = ? AND ? BETWEEN date_start AND date_end LIMIT 1`, [o.id, today()]);
		const base = { organization: o.name_short, id_organization: o.id, id_ledger: Number(l.id), no_period: !cur };
		if (!open.length) {
			rows.push({ ...base, state: "closed" });
			continue;
		}
		const period = ymd(open[0].date_start).slice(0, 7);
		const s = await c.closeState(req, l.id, period);
		const done = s.run ? s.run.steps : {};
		const steps = s.steps.map((code) => ({ code, status: (done[code] && done[code].status) || "pending" }));
		rows.push({ ...base, state: "open", period, months: open.length, steps, done: steps.filter((x) => ["ok", "warn", "skipped"].includes(x.status)).length });
	}
	return { rows };
}

/* ═══ Гроші ═══ */
async function moneyBlock(req, orgs) {
	const ids = orgs.map((o) => o.id);
	const list = (await require("../finance/money").accounts(req, { activeOnly: true })).filter((a) => a.type !== "imprest" && ids.includes(Number(a.id_organization)));
	const totals = new Map();
	for (const a of list) totals.set(a.currency, (totals.get(a.currency) || money.D(0)).plus(a.balance || 0));
	return {
		totals: [...totals].map(([currency, v]) => ({ currency, amount: v.toFixed(money.decimalsOf(currency)) })),
		rows: list.map((a) => ({ id: a.id, name: a.name, organization: a.organization, currency: a.currency, balance: a.balance, negative: money.D(a.balance || 0).sign() < 0 })),
	};
}

const BLOCKS = [["attention", null, attention], ["deadlines", "accounting.taxes", deadlines], ["closing", "accounting.closing", closing], ["money", "finance.money", moneyBlock]];
async function get(req, b) {
	const orgs = await orgsOf(req, b.id_organization);
	const out = { today: today(), organizations: orgs.map((o) => ({ id: o.id, name: o.name_short, signals: SIGNALS.has(String(o.country || "").toUpperCase()) && can(req, "accounting.taxes") })) };
	if (!orgs.length) return out;
	await Promise.all(
		BLOCKS.filter(([, page]) => !page || can(req, page)).map(async ([code, , fn]) => {
			try {
				out[code] = await fn(req, orgs);
			} catch (e) {
				logging.error("[desk]", code, e);
				out[code] = { rows: [], failed: 1 };
			}
		})
	);
	return out;
}
/** Сигнали пакета країни для однієї організації */
async function signals(req, b) {
	const [org] = can(req, "accounting.taxes") ? await orgsOf(req, b.id_organization) : [];
	const fn = org && b.id_organization && SIGNALS.get(String(org.country || "").toUpperCase());
	if (!fn) return { rows: [] };
	const rows = await fn(org);
	return { rows: rows.map((r) => ({ level: r.level in LEVELS ? r.level : "info", text: req.__(r.key, r.vars || {}), url: r.url || "", organization: org.name_short })) };
}

module.exports = { DAYS, PAGES, registerSignals, allowed, get, signals, _test: { attention, closing } };
