"use strict";

/**
 * Автоматизації: "Податковий календар" — обов'язки організацій (звіти, сплата, реєстрація).
 *   due_soon — до внутрішнього (а якщо його немає — законного) строку лишилось N днів або менше, обов'язок не виконано;
 *   overdue  — законний строк минув; status — змінився стан (фільтр — новий стан: прийнято, відхилено, сплачено…).
 * Дія tax_responsible — призначити відповідального.
 */
const C = require("./common");
const { pool, P, ev, field, sel } = C;
const T = `\`${P}tax_obligations\``;
const K = () => require("../../accounting/tax-calendar");
const CLOSED = "('sent', 'accepted', 'paid', 'not_needed')";

const find = (cond) => async (rule) => {
	await K().ready();
	const kind = K().KINDS.includes(rule.compiled.filter) ? rule.compiled.filter : null;
	const { sql, params } = cond(rule);
	const [rows] = await pool.query(`SELECT id, DATE_FORMAT(date_due, '%Y-%m-%d') AS ref FROM ${T} WHERE status NOT IN ${CLOSED}${kind ? " AND kind = ?" : ""} AND ${sql} ORDER BY date_due, id LIMIT 5000`, [...(kind ? [kind] : []), ...params]);
	return rows;
};

const taxCalendar = {
	key: "tax_calendar",
	group: "accounting",
	events: [ev("due_soon", { filter: "kinds", params: [C.days("days_before", 0)] }), ev("overdue", { filter: "kinds" }), ev("status", { filter: "statuses" })],
	fields: [
		field("organization", "enum", { source: "organizations" }), field("obligation_kind", "enum", { source: "kinds" }), field("status", "enum", { source: "statuses" }), field("amount_left", "number"), field("days_left", "number"),
		field("has_responsible", "bool"), field("title", "text"),
	],
	actions: { tax_responsible: { kind: "act", params: [sel("user", "users"), { key: "only_empty", type: "select", options: ["", "1"] }] } },
	varKeys: ["id", "title", "kind", "period", "due", "days", "amount", "currency", "status", "organization", "url"],
	ready: () => K().ready(),
	async dicts(idLang) {
		const t = await C.translator(idLang);
		return { organizations: await C.organizations(), kinds: C.list(t, "taxcal.kind", K().KINDS), statuses: C.list(t, "taxcal.status", K().STATUSES) };
	},
	async load(id) {
		await K().ready();
		const [[o]] = await pool.query(`SELECT o.*, g.name_short AS organization, g.base_currency, s.id_responsible AS org_responsible, s.id_manager AS org_manager FROM ${T} o JOIN \`${P}organizations\` g ON g.id = o.id_organization LEFT JOIN \`${P}tax_calendar_settings\` s ON s.id_organization = o.id_organization WHERE o.id = ?`, [id]);
		if (!o) return null;
		const left = o.amount_plan === null ? null : C.D(o.amount_plan).minus(o.amount_fact);
		return { ...o, name: o.source === "manual" ? o.title : await C.text(o.title, { n: o.qty || "" }), left: left === null ? null : (left.sign() > 0 ? left : C.D(0)).toFixed(2), kind_name: await C.text(`taxcal.kind.${o.kind}`), status_name: await C.text(`taxcal.status.${o.status}`) };
	},
	async value(key, o) {
		switch (key) {
			case "organization": return o.id_organization;
			case "obligation_kind": return o.kind;
			case "status": return o.status;
			case "amount_left": return o.left === null ? null : Number(o.left);
			case "days_left": return C.left(o.date_due);
			case "has_responsible": return !!taxCalendar.responsible(o);
			case "title": return o.name;
		}
		return null;
	},
	vars: (o) => ({ id: o.id, title: o.name, kind: o.kind_name, period: String(o.period || "").split(":")[0], due: C.ymd(o.date_due), days: Math.abs(C.left(o.date_due)), amount: o.kind === "pay" ? o.left || "" : "", currency: o.kind === "pay" && o.left ? o.base_currency : "", status: o.status_name, organization: o.organization, url: C.appUrl(taxCalendar.url(o)) }),
	payload: ({ org_responsible, org_manager, ...o }) => o,
	responsible: (o) => o.id_responsible || o.org_responsible || o.org_manager || null,
	title: (o) => `${o.organization}: ${o.name}${o.period ? ` (${String(o.period).split(":")[0]})` : ""}`,
	url: (o) => (o.id_organization ? `/finance/tax-calendar/?org=${o.id_organization}&year=${C.ymd(o.date_due).slice(0, 4)}` : "/finance/tax-calendar/"),
	matches: (event, filter, extra, o) => !filter || event !== "status" || filter === o.status,
	sample: () => C.latest(T, `status NOT IN ${CLOSED}`),
	watch: {
		events: ["status"],
		table: T, id: "id", state: "status", at: "date_edit", baseline: true,
		// Новий обов'язок — це план, а не зміна стану
		on: (prev) => (prev === null ? [] : [{ event: "status" }]),
	},
	polled: {
		due_soon: find((rule) => ({ sql: "COALESCE(date_internal, date_due) <= ? AND date_due >= ?", params: [C.addDays(C.today(), C.dayParam(rule, "days_before")), C.today()] })),
		overdue: find(() => ({ sql: "date_due < ?", params: [C.today()] })),
	},
	every: { due_soon: C.HOUR / 2, overdue: C.HOUR / 2 },
	async act(type, p, o) {
		if (type !== "tax_responsible") return "skip";
		const user = Number(p.user) || 0;
		if ((p.only_empty && o.id_responsible) || Number(o.id_responsible) === user) return "skip";
		const [[u]] = await pool.query(`SELECT id FROM \`${P}users\` WHERE id = ? AND active = 1`, [user]);
		if (!u) throw new Error(await C.text("automations.x.user"));
		await pool.query(`UPDATE ${T} SET id_responsible = ?, date_edit = NOW() WHERE id = ?`, [user, o.id]);
		await pool.query(`INSERT INTO \`${P}tax_obligations_log\` (id_obligation, field, value_old, value_new, id_user, date_add) VALUES (?, 'responsible', ?, ?, NULL, NOW())`, [o.id, o.id_responsible, user]);
		o.id_responsible = user;
		return "ok";
	},
};

module.exports = taxCalendar;
