"use strict";

/**
 * Автоматизації: "Рух грошей" (операції по рахунках і касах) і "Рахунки і каси" (залишки).
 *   money    — received, paid: проведено надходження або видачу; voided: операцію скасовано.
 *   accounts — below: залишок став меншим за вказану суму; above: більшим (ліміт каси, вільні гроші).
 */
const C = require("./common");
const { pool, P, ev, field } = C;
const OPS = `\`${P}money_operations\``;
const ACC = `\`${P}money_accounts\``;
const TYPES = ["cash", "bank", "payment_system", "imprest", "other"];

const accounts = async () => (await pool.query(`SELECT a.id, CONCAT(a.name, ' (', a.currency, ')') AS name FROM ${ACC} a WHERE a.active = 1 ORDER BY a.sort_order, a.name`))[0];
const items = async () => (await pool.query(`SELECT id, name FROM \`${P}money_cashflow_items\` WHERE active = 1 ORDER BY sort_order, name`))[0];
const types = (t) => C.list(t, "finance.account_type", TYPES);

const money = {
	key: "money",
	group: "accounting",
	events: [ev("received", { filter: "accounts" }), ev("paid", { filter: "accounts" }), ev("voided", { filter: "accounts" })],
	fields: [
		field("organization", "enum", { source: "organizations" }), field("account", "enum", { source: "accounts" }), field("account_type", "enum", { source: "account_types" }), field("cashflow_item", "enum", { source: "items" }), field("has_item", "bool"),
		field("amount_base", "number"), field("currency", "text"), field("party", "text"), field("has_party", "bool"), field("has_contract", "bool"), field("description", "text"),
	],
	actions: {},
	varKeys: ["id", "number", "date", "amount", "currency", "party", "account", "organization", "description", "url"],
	ready: () => require("../../finance/money").ready(),
	dicts: async (idLang) => ({ organizations: await C.organizations(), accounts: await accounts(), items: await items(), account_types: types(await C.translator(idLang)) }),
	async load(id) {
		const [[o]] = await pool.query(`SELECT o.*, a.name AS account, a.type AS account_type, a.id_user AS account_user, c.id_user AS contract_user FROM ${OPS} o LEFT JOIN ${ACC} a ON a.id = o.id_account LEFT JOIN \`${P}contracts\` c ON c.id = o.id_contract WHERE o.id = ?`, [id]);
		if (!o) return null;
		return { ...o, party: await C.partyName(o), organization: await C.orgName(o.id_organization) };
	},
	async value(key, o) {
		switch (key) {
			case "organization": return o.id_organization;
			case "account": return o.id_account;
			case "account_type": return o.account_type;
			case "cashflow_item": return o.id_cashflow_item;
			case "has_item": return !!o.id_cashflow_item;
			case "amount_base": return o.amount_base === null ? C.base(o.amount, o.currency, C.ymd(o.op_date)) : Number(o.amount_base);
			case "currency": return o.currency;
			case "party": return o.party;
			case "has_party": return !!(o.id_client || o.id_supplier || o.id_employee);
			case "has_contract": return !!o.id_contract;
			case "description": return o.description || "";
		}
		return null;
	},
	vars: (o) => ({ id: o.id, number: o.number, date: C.ymd(o.op_date), amount: C.D(o.amount).toFixed(2), currency: o.currency, party: o.party, account: o.account || "", organization: o.organization, description: o.description || "", url: C.appUrl(money.url(o)) }),
	payload: ({ account_user, contract_user, ...o }) => o,
	responsible: (o) => o.contract_user || o.account_user || o.id_user || null,
	title: (o) => [o.number, o.party].filter(Boolean).join(" · "),
	url: (o) => `/finance/money/?q=${encodeURIComponent(o.number)}`,
	matches: (event, filter, extra, o) => !filter || Number(filter) === Number(o.id_account),
	sample: () => C.latest(OPS),
	watch: {
		events: ["received", "paid", "voided"],
		table: `${OPS} o`, id: "o.id", at: "GREATEST(o.date_add, IF(o.status = 'void', o.date_edit, o.date_add))",
		state: "CONCAT(o.type, ':', o.status)",
		// Видача зарплати чи комісія — теж видача; переміщення між своїми рахунками подій не дає
		where: "o.type <> 'transfer'",
		prune: true,
		on(prev, state) {
			const [type, status] = state.split(":");
			if (status === "void") return [{ event: "voided" }];
			return prev === null ? [{ event: type === "receipt" ? "received" : "paid" }] : [];
		},
	},
};

/** Рахунки, залишок яких менший (sign < 0) або більший за межу; порівнюється у валюті рахунку */
const level = (sign) => async (rule) => {
	const limit = C.D(String((rule.compiled.params || {}).balance ?? 0));
	const only = Number(rule.compiled.filter) || 0;
	const [rows] = await pool.query(`SELECT id FROM ${ACC} WHERE active = 1${only ? " AND id = ?" : ""}`, only ? [only] : []);
	const bal = await require("../../finance/money").balances(rows.map((r) => Number(r.id)));
	return [...bal].filter(([, v]) => (sign < 0 ? v.lt(limit) : v.gt(limit))).map(([id]) => id);
};
const limitParam = { key: "balance", type: "number", required: true, label_key: "automations.p.balance" };
const accountsProvider = {
	key: "accounts",
	group: "accounting",
	events: [ev("below", { filter: "accounts", params: [limitParam] }), ev("above", { filter: "accounts", params: [limitParam] })],
	fields: [field("organization", "enum", { source: "organizations" }), field("account", "enum", { source: "accounts" }), field("account_type", "enum", { source: "account_types" }), field("currency", "text"), field("balance", "number")],
	actions: {},
	varKeys: ["id", "account", "balance", "currency", "organization", "url"],
	ready: () => require("../../finance/money").ready(),
	dicts: async (idLang) => ({ organizations: await C.organizations(), accounts: await accounts(), account_types: types(await C.translator(idLang)) }),
	async load(id) {
		const [[a]] = await pool.query(`SELECT * FROM ${ACC} WHERE id = ? AND active = 1`, [id]);
		if (!a) return null;
		const b = (await require("../../finance/money").balances([Number(id)])).get(Number(id));
		return { ...a, balance: b ? b.toFixed(2) : "0.00", organization: await C.orgName(a.id_organization) };
	},
	async value(key, a) {
		return { organization: a.id_organization, account: a.id, account_type: a.type, currency: a.currency, balance: Number(a.balance) }[key] ?? null;
	},
	vars: (a) => ({ id: a.id, account: a.name, balance: a.balance, currency: a.currency, organization: a.organization, url: C.appUrl("/finance/accounts/") }),
	payload: ({ import_profile, ...a }) => a,
	responsible: (a) => a.id_user || null,
	title: (a) => `${a.name}: ${a.balance} ${a.currency}`,
	url: () => "/finance/accounts/",
	matches: () => true,
	sample: () => C.latest(ACC, "active = 1"),
	levels: { below: level(-1), above: level(1) },
};

module.exports = [money, accountsProvider];
