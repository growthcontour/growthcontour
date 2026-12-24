"use strict";

/**
 * Автоматизації України (Налаштування → Автоматизації, розділ "Облік"):
 *   ua_vat_invoices — ПН / РК: змінився стан (зареєстровано, зупинено, відмова…), наближається граничний строк реєстрації, строк минув;
 *   ua_tax_reports  — податкові й фінансові звіти: змінився стан (надіслано, прийнято, відхилено за квитанцією), немає квитанції № 2.
 * Стани змінюються з квитанцій, реєстру й вручну; рушій бачить їх у таблицях (controllers/automation/streams.js).
 */
const C = require("../../../controllers/automation/accounting/common");
const { pool, T, P } = require("./db");

const TR = `\`${P}modules_accountingua_reports\``;
const VST = ["draft", "ready", "sent", "registered", "blocked", "rejected", "cancelled"];
const RST = ["draft", "ready", "sent", "accepted", "rejected"];
const L = "modules.accountingUA.au.";
const own = (key, type, extra = {}) => ({ key, type, label_key: L + "f_" + key, ...extra });
const OPEN = "v.direction = 'out' AND v.status IN ('draft', 'ready', 'sent', 'rejected') AND v.deadline IS NOT NULL";
const DIRECTIONS = ["out", "in"];

const byDeadline = (cond) => async (rule) => {
	const { sql, params } = cond(rule);
	const [rows] = await pool.query(`SELECT v.id, DATE_FORMAT(v.deadline, '%Y-%m-%d') AS ref FROM ${T.vi} v WHERE ${OPEN} AND ${sql} ORDER BY v.deadline, v.id LIMIT 5000`, params);
	return rows;
};

const invoices = {
	key: "ua_vat_invoices",
	label: L + "invoices",
	group: "accounting",
	events: [C.ev("status", { filter: "statuses" }), C.ev("due_soon", { params: [C.days("days_before", 0)] }), C.ev("overdue")],
	fields: [
		C.field("organization", "enum", { source: "organizations" }), own("direction", "enum", { source: "directions" }), C.field("doc_kind", "enum", { source: "kinds" }), C.field("status", "enum", { source: "statuses" }),
		own("vat", "number"), own("total", "number"), C.field("days_left", "number"), C.field("party", "text"),
	],
	actions: {},
	varKeys: ["id", "number", "kind", "date", "party", "vat", "total", "status", "deadline", "days", "reason", "organization", "url"],
	ready: () => require("./db").ensure(),
	async dicts(idLang) {
		const t = await C.translator(idLang);
		return { organizations: await C.organizations(), statuses: C.list(t, "modules.accountingUA.vst", VST), directions: C.list(t, L + "direction", DIRECTIONS), kinds: C.list(t, L + "kind", ["pn", "rk"]) };
	},
	async load(id) {
		const [[v]] = await pool.query(`SELECT v.*, c.id_manager FROM ${T.vi} v LEFT JOIN ${T.cl} c ON c.id = v.id_client WHERE v.id = ?`, [id]);
		if (!v) return null;
		await require("./submissions").ensure();
		const [[r]] = await pool.query(`SELECT reason FROM \`${P}modules_accountingua_receipts\` WHERE id_invoice = ? AND reason IS NOT NULL ORDER BY id DESC LIMIT 1`, [v.id]);
		return { ...v, reason: ["blocked", "rejected"].includes(v.status) && r ? String(r.reason).slice(0, 1000) : "", organization: await C.orgName(v.id_organization), kind_name: await C.text(L + "kind." + v.kind), status_name: await C.text("modules.accountingUA.vst." + v.status) };
	},
	async value(key, v) {
		switch (key) {
			case "organization": return v.id_organization;
			case "direction": return v.direction;
			case "doc_kind": return v.kind;
			case "status": return v.status;
			// РК на зменшення має від'ємні суми: умова порівнює розмір
			case "vat": return Math.abs(Number(v.vat));
			case "total": return Math.abs(Number(v.total));
			case "days_left": return v.deadline ? C.left(v.deadline) : null;
			case "party": return v.party_name;
		}
		return null;
	},
	vars: (v) => ({ id: v.id, number: v.number, kind: v.kind_name, date: C.ymd(v.date), party: v.party_name, vat: C.D(v.vat).toFixed(2), total: C.D(v.total).toFixed(2), status: v.status_name, deadline: C.ymd(v.deadline) || "", days: v.deadline ? Math.abs(C.left(v.deadline)) : "", reason: v.reason, organization: v.organization, url: C.appUrl("/modules/accountingUA/taxes/") }),
	payload: ({ id_manager, lines, ...v }) => v,
	responsible: (v) => v.id_manager || null,
	title: (v) => `${v.kind_name} № ${v.number || "—"} · ${v.party_name}`,
	url: () => "/modules/accountingUA/taxes/",
	matches: (event, filter, extra, v) => !filter || filter === v.status,
	sample: () => C.latest(T.vi, "direction = 'out'"),
	watch: {
		events: ["status"],
		table: `${T.vi} v`, id: "v.id", state: "v.status", at: "v.date_edit", baseline: true,
		on: (prev, state) => (prev === null && ["draft", "registered"].includes(state) ? [] : [{ event: "status" }]),
	},
	polled: {
		due_soon: byDeadline((rule) => ({ sql: "v.deadline BETWEEN ? AND ?", params: [C.today(), C.addDays(C.today(), C.dayParam(rule, "days_before"))] })),
		overdue: byDeadline(() => ({ sql: "v.deadline < ?", params: [C.today()] })),
	},
	every: { due_soon: C.HOUR / 2, overdue: C.HOUR / 2 },
};

const reports = {
	key: "ua_tax_reports",
	label: L + "reports",
	group: "accounting",
	events: [C.ev("status", { filter: "statuses" }), { key: "no_receipt", label: L + "no_receipt", params: [C.days("days_after", 1)] }],
	fields: [C.field("organization", "enum", { source: "organizations" }), own("report", "enum", { source: "reports" }), C.field("status", "enum", { source: "statuses" }), own("pay", "number"), C.field("days_left", "number")],
	actions: {},
	varKeys: ["id", "title", "period", "status", "pay", "due", "reason", "reg_number", "organization", "url"],
	ready: async () => {
		await require("./reports").ensure();
		await require("./submissions").ensure();
	},
	async dicts(idLang) {
		const t = await C.translator(idLang);
		const codes = require("../data/declarations.json").declarations.map((d) => d.code);
		return { organizations: await C.organizations(), statuses: RST.map((s) => ({ id: s, name: t("modules.accountingUA.rp.st_" + s) })), reports: codes.map((c) => ({ id: c, name: t("modules.accountingUA.rp.c_" + c) })) };
	},
	async load(id) {
		const [[r]] = await pool.query(`SELECT id, id_organization, code, year, n, period_from, period_to, doc_stan, status, pay, due, reg_number, date_sent, date_add FROM ${TR} WHERE id = ?`, [id]);
		if (!r) return null;
		const [[s]] = await pool.query(`SELECT reason, id_user FROM \`${P}modules_accountingua_submissions\` WHERE id_report = ? ORDER BY id DESC LIMIT 1`, [r.id]);
		// Сума розрахунку зарплатних податків видима лише з правом на зарплату, а автоматизація права читача не знає
		if (require("./reports").isPit(r.code)) r.pay = 0;
		return { ...r, name: await C.text("modules.accountingUA.rp.c_" + r.code), status_name: await C.text("modules.accountingUA.rp.st_" + r.status), reason: r.status === "rejected" && s ? s.reason || "" : "", id_user: s ? s.id_user : null, organization: await C.orgName(r.id_organization) };
	},
	async value(key, r) {
		return { organization: r.id_organization, report: r.code, status: r.status, pay: Number(r.pay), days_left: r.due ? C.left(r.due) : null }[key] ?? null;
	},
	vars: (r) => ({ id: r.id, title: r.name, period: `${C.ymd(r.period_from)} – ${C.ymd(r.period_to)}`, status: r.status_name, pay: C.D(r.pay).toFixed(2), due: C.ymd(r.due) || "", reason: r.reason, reg_number: r.reg_number || "", organization: r.organization, url: C.appUrl("/modules/accountingUA/reports/") }),
	payload: ({ id_user, ...r }) => r,
	responsible: (r) => r.id_user || null,
	title: (r) => `${r.organization}: ${r.name}, ${C.ymd(r.period_to)}`,
	url: () => "/modules/accountingUA/reports/",
	matches: (event, filter, extra, r) => !filter || filter === r.status,
	sample: () => C.latest(TR),
	watch: { events: ["status"], table: TR, id: "id", state: "status", at: "date_edit", baseline: true, on: (prev) => (prev === null ? [] : [{ event: "status" }]) },
	polled: {
		async no_receipt(rule) {
			const [rows] = await pool.query(`SELECT id, DATE_FORMAT(date_sent, '%Y-%m-%d %H:%i') AS ref FROM ${TR} WHERE status = 'sent' AND date_sent < NOW() - INTERVAL ? DAY ORDER BY date_sent LIMIT 1000`, [Math.max(1, C.dayParam(rule, "days_after"))]);
			return rows;
		},
	},
	every: { no_receipt: C.HOUR / 2 },
};

module.exports = { register: (sdk) => [invoices, reports].forEach((p) => sdk.automations.register(p)), _test: { invoices, reports } };
