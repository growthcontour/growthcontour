"use strict";

/**
 * Автоматизації: "Взаєморозрахунки". Запис — непогашений документ боргу (відвантаження, надходження): оплати гасять найстаріші
 * борги, як у звіті за строками, тому часткова оплата зменшує залишок документа, а погашений документ події не дає.
 *   due_soon — до строку оплати лишилось N днів або менше; overdue — строк минув N днів тому. Фільтр — нам винні або винні ми.
 *   Один запуск на документ і строк; строк перенесли — запуск можливий ще раз.
 * Дія settlements_email — лист клієнтові-боржнику на основну адресу з його картки.
 */
const C = require("./common");
const { pool, P, ev, field } = C;
const T = `\`${P}settlements\``;
const S = () => require("../../finance/settlements");
const SIDES = ["receivable", "payable"];

/** Непогашені документи сторони: [{ row, open }] */
function openOf(rows, sign) {
	return S().allocate(rows, sign, C.today()).open;
}
const dueOf = (r) => C.ymd(r.due_date) || C.ymd(r.doc_date);

async function scan(side, pick) {
	await S().ready();
	const out = [];
	for (const s of side ? [side] : SIDES) {
		const sign = s === "payable" ? -1 : 1;
		const [keys] = await pool.query(`SELECT party_type, id_party, id_organization, currency FROM ${T} GROUP BY party_type, id_party, id_organization, currency HAVING SUM(amount) ${sign > 0 ? ">" : "<"} 0`);
		for (let i = 0; i < keys.length; i += 200) {
			const part = keys.slice(i, i + 200);
			const [rows] = await pool.query(`SELECT id, party_type, id_party, id_organization, currency, amount, doc_date, due_date FROM ${T} WHERE (party_type, id_party, id_organization, currency) IN (${part.map(() => "(?, ?, ?, ?)").join(", ")}) ORDER BY doc_date, id`, part.flatMap((k) => [k.party_type, k.id_party, k.id_organization, k.currency]));
			const by = new Map();
			for (const r of rows) {
				const k = `${r.party_type}:${r.id_party}:${r.id_organization}:${r.currency}`;
				(by.get(k) || by.set(k, []).get(k)).push(r);
			}
			for (const list of by.values()) for (const d of openOf(list, sign)) if (pick(dueOf(d.row))) out.push({ id: Number(d.row.id), ref: dueOf(d.row), due: dueOf(d.row) });
		}
	}
	return out.sort((a, b) => (a.due < b.due ? -1 : 1));
}
const side = (rule) => (SIDES.includes(rule.compiled.filter) ? rule.compiled.filter : null);

const settlements = {
	key: "settlements",
	group: "accounting",
	events: [ev("due_soon", { filter: "sides", params: [C.days("days_before", 0)] }), ev("overdue", { filter: "sides", params: [C.days("days_after", 1)] })],
	fields: [
		field("side", "enum", { source: "sides" }), field("organization", "enum", { source: "organizations" }), field("amount_base", "number"), field("currency", "text"), field("days_overdue", "number"), field("party_balance", "number"),
		field("party", "text"), field("doc_kind", "enum", { source: "kinds" }), field("has_contract", "bool"), field("has_email", "bool"),
	],
	actions: {
		settlements_email: { kind: "act", params: [{ key: "subject", type: "text", required: true, max: 255 }, { key: "text", type: "textarea", required: true, max: 10000 }] },
	},
	varKeys: ["id", "party", "document", "date", "due", "days", "amount", "currency", "balance", "organization", "contract", "url"],
	ready: () => S().ready(),
	async dicts(idLang) {
		const t = await C.translator(idLang);
		return { organizations: await C.organizations(), sides: SIDES.map((s) => ({ id: s, name: t(`settlements.${s}`) })), kinds: C.list(t, "settlements.kind", ["sale", "refund", "purchase", "supplier_payment", "adjustment", "opening", "claim"]) };
	},
	async load(id) {
		const [[x]] = await pool.query(`SELECT s.*, c.number AS contract, c.id_user AS contract_user FROM ${T} s LEFT JOIN \`${P}contracts\` c ON c.id = s.id_contract WHERE s.id = ?`, [id]);
		if (!x) return null;
		const [rows] = await pool.query(`SELECT id, amount, doc_date, due_date FROM ${T} WHERE party_type = ? AND id_party = ? AND id_organization = ? AND currency = ? ORDER BY doc_date, id`, [x.party_type, x.id_party, x.id_organization, x.currency]);
		const sign = C.D(x.amount).sign() < 0 ? -1 : 1;
		const a = S().allocate(rows, sign, C.today());
		const d = a.open.find((o) => Number(o.row.id) === Number(x.id));
		// Документ погашено — відкладені кроки (нагадати ще раз через тиждень) не виконуються
		if (!d) return null;
		const isClient = x.party_type === "client";
		const [[p]] = isClient
			? await pool.query(`SELECT display_name AS name, id_manager FROM \`${P}clients\` WHERE id = ?`, [x.id_party])
			: await pool.query(`SELECT name, email FROM \`${P}products_suppliers\` WHERE id = ?`, [x.id_party]);
		let email = (p && p.email) || "";
		if (isClient) {
			const [[e]] = await pool.query(`SELECT cp.value FROM \`${P}clients_contact_points\` cp JOIN \`${P}clients_contact_types\` ct ON ct.id = cp.id_contact_type AND ct.code = 'email' WHERE cp.id_client = ? ORDER BY cp.is_primary DESC, cp.id LIMIT 1`, [x.id_party]);
			email = (e && e.value) || "";
		}
		return { ...x, side: sign > 0 ? "receivable" : "payable", open: d.open.toFixed(2), balance: a.balance.abs().toFixed(2), due: dueOf(x), party: (p && p.name) || `#${x.id_party}`, email, manager: (p && p.id_manager) || null, organization: await C.orgName(x.id_organization) };
	},
	async value(key, x) {
		switch (key) {
			case "side": return x.side;
			case "organization": return x.id_organization;
			case "amount_base": return C.base(x.open, x.currency);
			case "party_balance": return C.base(x.balance, x.currency);
			case "currency": return x.currency;
			case "days_overdue": return Math.max(0, -C.left(x.due));
			case "party": return x.party;
			case "doc_kind": return x.kind;
			case "has_contract": return !!x.id_contract;
			case "has_email": return !!x.email;
		}
		return null;
	},
	vars: (x) => ({ id: x.id, party: x.party, document: x.document || "", date: C.ymd(x.doc_date), due: x.due, days: Math.abs(C.left(x.due)), amount: x.open, currency: x.currency, balance: x.balance, organization: x.organization, contract: x.contract || "", url: C.appUrl(settlements.url(x)) }),
	payload: ({ manager, contract_user, id_user, ...x }) => x,
	// Як у щоденних нагадуваннях: відповідальний за договір, потім менеджер клієнта
	responsible: (x) => x.contract_user || x.manager || null,
	title: (x) => `${x.party}: ${x.document || ""} ${x.open} ${x.currency}`.replace(/\s+/g, " "),
	url: (x) => (x.party_type ? `/finance/settlements/${x.party_type}/${x.id_party}/` : "/finance/settlements/"),
	matches: () => true,
	async sample() {
		const [x] = await scan(null, () => true);
		return x && x.id;
	},
	polled: {
		due_soon: (rule) => scan(side(rule), (due) => { const n = C.left(due); return n >= 0 && n <= C.dayParam(rule, "days_before"); }),
		overdue: (rule) => scan(side(rule), (due) => -C.left(due) >= Math.max(1, C.dayParam(rule, "days_after"))),
	},
	every: { due_soon: C.HOUR, overdue: C.HOUR },
	async act(type, p, x, ctx) {
		if (type !== "settlements_email") return "skip";
		// Лист про борг — лише тому, хто винен нам
		if (x.side !== "receivable" || !require("../../../helpers/security").isEmail(x.email)) return "skip";
		const [subject, body] = [ctx.render(p.subject).trim(), ctx.render(p.text).trim()];
		if (!subject || !body) return "skip";
		await require("../../mail/mail").sendClientEmail(x.email, subject, body);
		return "ok";
	},
};

module.exports = settlements;
