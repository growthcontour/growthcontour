"use strict";

/**
 * Каталог звітів: бухгалтерія, фінанси, податки (опис полів — controllers/reports/definitions.js).
 * Дані беруться з тих самих контролерів, що й на сторінках, від імені автора: доступ до організацій перевіряють вони.
 */
const MONEY = "#,##0.00";
const PCT = "0.00";
const PERIOD = { name: "period", type: "period", required: true };
const LEDGER = { name: "id_ledger", type: "ledger", required: true };
const ACCOUNT = { name: "account", type: "account", required: true };
const ORG = { name: "id_organization", type: "organization" };
const ACC = ["accounting.reports", "view"];
const MAX = 200000;

const num = (v) => (v === null || v === undefined || v === "" ? "" : Number(v));
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, num(o[k])]));
const acc = () => require("../accounting/reports");
const langOf = (ctx) => ctx.req.getLocale();
const f = (p, extra) => ({ id_ledger: p.id_ledger, account: p.account, from: p.date_from, to: p.date_to, max: MAX, ...extra });
const headOf = (r) => [[r.ledger.name, r.ledger.currency].join(", "), ...(r.account ? [`${r.account.code} ${r.account.name}`] : [])];
const BAL = ["open_dt", "open_ct", "turn_dt", "turn_ct", "close_dt", "close_ct"];
const balCols = BAL.map((k) => [k, 16, MONEY]);
const journalUrl = (r) => (r.id_journal ? `/finance/journal/?id=${r.id_journal}` : null);
/** Рядки сальдо на початок і кінець навколо рухів рахунку */
const around = (r, ctx, rows, name) => [{ [name]: ctx.t("reports.row.opening"), ...pick(r.opening, ["dt", "ct"]), _bold: true }, ...rows, { [name]: ctx.t("reports.row.turnover"), ...pick(r.turnover, ["dt", "ct"]), _bold: true }, { [name]: ctx.t("reports.row.closing"), ...pick(r.closing, ["dt", "ct"]), _bold: true }];

const REPORTS = [
	{
		key: "acc_trial_balance",
		group: "accounting",
		perm: ACC,
		scope: "org",
		params: [PERIOD, LEDGER, { name: "level", type: "number", min: 0, max: 9, default: 0 }],
		async run(p, ctx) {
			const r = await acc().trialBalance(ctx.req, f(p, { level: p.level }), langOf(ctx));
			return { info: headOf(r), sheets: [{ key: "trial_balance", columns: [["code", 12], ["account_name", 44], ...balCols], rows: r.rows.map((x) => ({ code: x.code, account_name: x.name, ...pick(x, BAL), _indent: x.depth, _bold: x.group, _url: `/finance/reports/?ledger=${r.ledger.id}&account=${encodeURIComponent(x.code)}&from=${r.from}&to=${r.to}` })), total: pick(r.total, BAL) }] };
		},
	},
	{
		key: "acc_general_ledger",
		group: "accounting",
		perm: ACC,
		scope: "org",
		params: [PERIOD, LEDGER, { name: "accounts", type: "text" }],
		async run(p, ctx) {
			const r = await acc().generalLedger(ctx.req, f(p, { accounts: p.accounts }), langOf(ctx));
			return { info: headOf(r), sheets: [{ key: "general_ledger", columns: [["code", 12], ["account_name", 40], ["month", 10], ["open_dt", 16, MONEY], ["open_ct", 16, MONEY], ["turn_dt", 16, MONEY], ["turn_ct", 16, MONEY], ["close_dt", 16, MONEY], ["close_ct", 16, MONEY], ["corr", 60]], rows: r.accounts.flatMap((a) => a.months.map((m) => ({ code: a.code, account_name: a.name, month: m.month, ...pick({ ...m, turn_dt: m.dt, turn_ct: m.ct }, BAL), corr: a.corr.map((c, i) => (Number(m.by[i]) ? `${c}: ${m.by[i]}` : "")).filter(Boolean).join("; ") }))) }] };
		},
	},
	{
		key: "acc_card",
		group: "accounting",
		perm: ACC,
		scope: "org",
		params: [PERIOD, LEDGER, ACCOUNT],
		async run(p, ctx) {
			const r = await acc().accountCard(ctx.req, f(p), langOf(ctx));
			const rows = r.rows.map((x) => ({ number: x.number, date: x.date, description: x.description, corr: x.corr, dt: num(x.dt), ct: num(x.ct), balance: num(x.balance), qty: num(x.qty), currency: x.currency || "", amount_cur: num(x.amount_cur), _url: journalUrl(x) }));
			return { info: headOf(r), sheets: [{ key: "account_card", columns: [["date", 12], ["number", 16], ["description", 60], ["corr", 12], ["dt", 16, MONEY], ["ct", 16, MONEY], ["balance", 16, MONEY], ["qty", 10], ["amount_cur", 14, MONEY], ["currency", 6]], rows: around(r, ctx, rows, "description") }] };
		},
	},
	{
		key: "acc_analysis",
		group: "accounting",
		perm: ACC,
		scope: "org",
		params: [PERIOD, LEDGER, ACCOUNT],
		async run(p, ctx) {
			const r = await acc().accountAnalysis(ctx.req, f(p), langOf(ctx));
			return { info: headOf(r), sheets: [{ key: "account_analysis", columns: [["code", 12, null, "@reports.cols.corr"], ["account_name", 50], ["dt", 16, MONEY], ["ct", 16, MONEY]], rows: around(r, ctx, r.rows.map((x) => ({ code: x.code, account_name: x.name, ...pick(x, ["dt", "ct"]) })), "account_name") }] };
		},
	},
	{
		key: "acc_dimension",
		group: "accounting",
		perm: ACC,
		scope: "org",
		params: [PERIOD, LEDGER, ACCOUNT, { name: "slot", type: "number", min: 1, max: 5, default: 1 }],
		async run(p, ctx) {
			const r = await acc().dimensionAnalysis(ctx.req, f(p, { slot: p.slot }), langOf(ctx));
			return { info: headOf(r), sheets: [{ key: "dimension", columns: [["label", 50], ...balCols], rows: r.rows.map((x) => ({ label: x.name || ctx.t("reports.row.none"), ...pick(x, BAL) })), total: pick(r.total, BAL) }] };
		},
	},
	{
		key: "acc_registration",
		group: "accounting",
		perm: ACC,
		scope: "org",
		params: [PERIOD, LEDGER, { name: "accounts", type: "text" }],
		async run(p, ctx) {
			const r = await acc().registration(ctx.req, f(p, { accounts: p.accounts }), langOf(ctx));
			return { info: headOf(r), sheets: [{ key: "registration", columns: [["date", 12], ["number", 16], ["description", 60], ["account_dt", 12], ["account_ct", 12], ["amount", 16, MONEY], ["qty", 10], ["amount_cur", 14, MONEY], ["currency", 6]], rows: r.rows.map((x) => ({ date: x.date, number: x.number, description: x.description, account_dt: x.dt.code, account_ct: x.ct.code, amount: num(x.amount), qty: num(x.qty), amount_cur: num(x.amount_cur), currency: x.currency || "", _url: journalUrl(x) })), total: { amount: num(r.total) } }] };
		},
	},
	{
		key: "acc_documents",
		group: "accounting",
		perm: ACC,
		scope: "org",
		params: [PERIOD, LEDGER],
		async run(p, ctx) {
			const r = await acc().documentsRegister(ctx.req, f(p));
			return { info: headOf(r), sheets: [{ key: "documents", columns: [["date", 12], ["description", 60], ["number", 30, null, "@reports.cols.journal"], ["count", 10], ["amount", 16, MONEY]], rows: r.rows.map((x) => ({ date: x.date, description: x.description || `${x.source_type} ${x.source_id}`, number: x.numbers, count: x.count, amount: num(x.total), _url: journalUrl(x) })), total: { amount: num(r.total) } }] };
		},
	},
	{
		key: "acc_result",
		group: "accounting",
		perm: ACC,
		scope: "org",
		params: [PERIOD, LEDGER],
		async run(p, ctx) {
			const r = await acc().finResult(ctx.req, f(p), langOf(ctx));
			const part = (type, key, sum) => [...r.rows.filter((x) => x.type === type).map((x) => ({ code: x.code, account_name: x.name, amount: num(x.amount) })), { account_name: ctx.t(`reports.row.${key}`), amount: num(sum), _bold: true }];
			return { info: headOf(r), sheets: [{ key: "result", columns: [["code", 12], ["account_name", 50], ["amount", 18, MONEY]], rows: [...part("income", "income", r.income), ...part("expense", "expense", r.expense), { account_name: ctx.t("reports.row.result"), amount: num(r.result), _bold: true }] }] };
		},
	},

	/* ─── Фінанси ─── */
	{
		key: "debts_aging",
		group: "finance",
		perm: ["finance.settlements", "view"],
		scope: "org",
		params: [{ name: "side", type: "select", options: ["receivable", "payable"], default: "receivable" }, { name: "as_of", type: "date" }, ORG, { name: "currency", type: "currency" }, { name: "overdue_only", type: "bool" }],
		async run(p, ctx) {
			const r = await require("../finance/settlements").aging(ctx.req, { side: p.side, as_of: p.as_of, id_organization: p.id_organization, currency: p.currency, overdue_only: p.overdue_only, max: 50000 });
			const sums = ["balance", "current", "d30", "d60", "d90", "d90p", "overdue"];
			return { info: [r.as_of || ""].filter(Boolean), sheets: [{ key: "debts", columns: [["party", 40], ["organization", 24], ["currency", 6], ["balance", 16, MONEY], ["current", 16, MONEY], ["d30", 14, MONEY], ["d60", 14, MONEY], ["d90", 14, MONEY], ["d90p", 14, MONEY], ["overdue", 16, MONEY], ["oldest_due", 12]], rows: [...r.rows.map((x) => ({ party: x.name, organization: x.organization, currency: x.currency, ...pick(x, sums), oldest_due: x.oldest_due || "", _url: `/finance/settlements/${x.party_type}/${x.id_party}/` })), ...r.totals.map((t) => ({ party: ctx.t("reports.total"), currency: t.currency, ...pick(t, sums), _bold: true }))] }] };
		},
	},
	{
		key: "liquidity",
		group: "finance",
		perm: ["finance.calendar", "view"],
		scope: "org",
		params: [{ name: "step", type: "select", options: ["day", "week", "month"], default: "week" }, { name: "periods", type: "number", min: 1, max: 92, default: 13 }, ORG, { name: "currency", type: "currency" }, { name: "with_overdue", type: "bool", default: true }],
		async run(p, ctx) {
			const r = await require("../finance/calendar").forecast(ctx.req, { step: p.step, periods: p.periods, id_organization: p.id_organization, currency: p.currency, overdue: p.with_overdue });
			const sheets = [
				{ key: "liquidity", columns: [["period", 26], ["opening", 16, MONEY], ["inflow", 16, MONEY], ["outflow", 16, MONEY], ["net", 16, MONEY], ["closing", 16, MONEY], ["gap", 12]], rows: r.columns.map((c, i) => ({ period: i ? (c.from === c.to ? c.from : `${c.from} — ${c.to}`) : ctx.t("reports.row.overdue"), opening: num(c.opening), inflow: num(c.in), outflow: num(c.out), net: num(c.net), closing: num(c.closing), gap: c.gap ? ctx.t("reports.row.gap") : "", _bold: c.gap })) },
				{ key: "liquidity_items", columns: [["date", 12], ["direction", 14], ["label", 44], ["description", 40], ["inflow", 16, MONEY], ["outflow", 16, MONEY]], rows: r.entries.map((e) => ({ date: e.date, direction: ctx.t(`reports.row.src_${e.source}`), label: e.title, description: e.note || "", inflow: e.direction === "in" ? num(e.amount) : "", outflow: e.direction === "out" ? num(e.amount) : "", _url: e.url || null })), totals: ["inflow", "outflow"] },
			];
			return { info: [r.currency, `${ctx.t("reports.row.min_balance")}: ${r.min_balance}`, ...(r.first_gap ? [`${ctx.t("reports.row.gap")}: ${r.first_gap.from}, ${r.first_gap.closing}`] : [])], sheets };
		},
	},
	{
		// Чинні бюджети організацій: план, факт, очікування року; показники (EBITDA, залишки) — окремим аркушем
		key: "budget_fact",
		group: "finance",
		perm: ["finance.budgets", "view"],
		scope: "org",
		params: [
			{ name: "budget_kind", type: "select", options: ["cashflow", "pl", "sales", "purchases", "payroll", "capex"], default: "cashflow" },
			{ name: "budget_dim", type: "select", options: ["auto", "category", "brand", "manager", "channel", "site", "supplier", "asset_kind", "department"], default: "auto" },
			{ name: "scenario", type: "select", options: ["base", "optimistic", "pessimistic"], default: "base" },
			{ name: "year", type: "year" }, ORG, { name: "currency", type: "currency" }, { name: "external", type: "bool" },
		],
		async run(p, ctx) {
			const r = await require("../finance/budgets").summary(ctx.req, { kind: p.budget_kind, dim: p.budget_dim, scenario: p.scenario, year: p.year || undefined, organizations: p.id_organization ? [p.id_organization] : null, currency: p.currency, external: p.external });
			const t = r.table;
			const sum = (a) => a.reduce((s, v) => s + Number(v), 0);
			const months = Array.from({ length: 12 }, (_, i) => i);
			const T = (k) => ctx.req.__(`budgets.${k}`);
			const row = (section, name, x, bold, qty) => {
				const [plan, fact] = qty ? [x.plan_q, x.fact_q] : [x.plan, x.fact];
				const [a, b] = [sum(plan), sum(fact)];
				return { direction: section, label: name, plan: a, fact: b, diff: b - a, done: a ? Math.round((b / a) * 10000) / 100 : "", expected: qty ? "" : sum(x.expected), ...Object.fromEntries(months.flatMap((i) => [[`p${i}`, num(plan[i])], [`f${i}`, num(fact[i])]])), _bold: bold };
			};
			const cols = months.flatMap((i) => [[`p${i}`, 13, MONEY, `${String(i + 1).padStart(2, "0")} ${ctx.t("reports.cols.plan")}`], [`f${i}`, 13, MONEY, `${String(i + 1).padStart(2, "0")} ${ctx.t("reports.cols.fact")}`]]);
			const rows = t.groups.flatMap((g) => {
				const count = g.mode === "count";
				const name = T(`section.${g.section}`);
				return [...g.rows.map((x) => row(name, x.name, x, g.single, count)), ...(g.single ? [] : [row(name, ctx.t("reports.total"), g.total, true, count)])];
			});
			const metrics = t.metrics.map((m) => ({ label: T(`metric.${m.key}`), plan: m.plan.total === null ? "" : num(m.plan.total), fact: m.fact.total === null ? "" : num(m.fact.total), expected: m.expected.total === null ? "" : num(m.expected.total), _bold: !m.pct }));
			return {
				info: [`${T(`kind.${t.kind}`)}, ${t.year}, ${t.currency}, ${T(`scenario.${r.scenario}`)}`, ...(r.missing.length ? [`${T("missing")} ${r.missing.join(", ")}`] : [])],
				sheets: [
					{ key: "budget", columns: [["direction", 18], ["label", 36], ["plan", 16, MONEY], ["fact", 16, MONEY], ["diff", 16, MONEY], ["done", 10, PCT], ["expected", 16, MONEY]], rows },
					...(metrics.length ? [{ key: "budget_metrics", columns: [["label", 36], ["plan", 16, MONEY], ["fact", 16, MONEY], ["expected", 16, MONEY]], rows: metrics }] : []),
					{ key: "budget_months", columns: [["direction", 18], ["label", 36], ...cols], rows },
				],
			};
		},
	},
	{
		key: "profit_loss",
		group: "finance",
		perm: ["finance.pl", "view"],
		scope: "org",
		params: [PERIOD, { name: "by", type: "select", options: ["month", "quarter", "year", "organization", "channel", "manager", "department", "project"], default: "month" }, ORG],
		async run(p, ctx) {
			const r = await require("../finance/pl").report(ctx.req, { from: p.date_from, to: p.date_to, by: p.by, id_organization: p.id_organization });
			const n = r.columns.length;
			const cols = [...r.columns.map((c, i) => [`c${i}`, 15, MONEY, c.label || "—"]), [`c${n}`, 16, MONEY, "@reports.total"]];
			return { info: [r.base], sheets: [{ key: "profit_loss", columns: [["label", 40], ...cols], rows: r.rows.map((x) => ({ label: x.label, ...Object.fromEntries(x.values.map((v, i) => [`c${i}`, num(v)])), _bold: x.kind === "total", _indent: x.kind === "item" ? 1 : 0 })) }] };
		},
	},
	{
		key: "tax_calendar",
		group: "tax",
		perm: ["accounting.taxes", "view"],
		scope: "org",
		params: [{ name: "id_organization", type: "organization", required: true }, { name: "year", type: "year" }],
		async run(p, ctx) {
			const r = await require("../accounting/tax-calendar").list(ctx.req, { id_organization: p.id_organization, year: p.year || Number(require("../finance/settlements").today().slice(0, 4)) });
			return { info: [r.currency], sheets: [{ key: "tax_calendar", columns: [["date", 12, null, "@reports.cols.due_date"], ["label", 50], ["period", 14], ["state", 16], ["amount", 16, MONEY], ["paid", 16, MONEY]], rows: r.rows.map((x) => taxRow(x, ctx)) }] };
		},
	},
];
function taxRow(x, ctx) {
	const title = x.source === "manual" ? x.title : ctx.req.__(x.title, { n: x.qty === null ? "" : x.qty });
	return { date: x.date_due, label: title, period: x.period || "", state: ctx.t(`taxcal.status.${x.status}`, x.status), amount: num(x.amount_plan), paid: num(x.amount_fact), _url: x.url || null };
}

module.exports = { REPORTS };
