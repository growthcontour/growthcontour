"use strict";

/**
 * Головна книга в пам'яті для наскрізних сценаріїв: документ → правила проведення пакета (rules/*.json, план 291) → проводки →
 * оборотно-сальдова відомість, закриття періоду, форми фінзвітності. Правила, формули й форми — ті самі, що працюють у системі;
 * замінено лише базу даних.
 */
const fs = require("fs");
const path = require("path");
const assert = require("node:assert");
const { D } = require("../../../../helpers/money");
const posting = require("../../../../controllers/accounting/posting");
const statements = require("../../../../controllers/accounting/statements");

const DIR = path.join(__dirname, "..", "..");
const read = (f) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));
const RULES = fs.readdirSync(path.join(DIR, "rules")).filter((f) => f.endsWith(".json")).flatMap((f) => read(`rules/${f}`));
const ACCOUNTS = new Set(read("charts/ua-291.json").accounts.map((a) => String(a.code)));
const FORMS = new Map(["ua-small", "ua-full", "ua-micro"].flatMap((f) => read(`report-forms/${f}.json`)).map((f) => [f.code, f]));

class Ledger {
	constructor() {
		this.lines = [];
	}
	/** Провести документ за правилами пакета; повертає його проводки */
	async doc(type, date, vars) {
		const rules = RULES.filter((r) => r.doc_type === type).sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
		assert.ok(rules.length, `немає правил для ${type}`);
		const out = [];
		for (const r of rules) out.push(...(await posting.evalRule(r, { date, id_organization: 1, country: "UA", vars })));
		assert.ok(out.length, `${type}: документ не дав проводок`);
		for (const l of out) this.entry(date, l.dt, l.ct, l.amount, type);
		return out.map((l) => `${l.dt}/${l.ct} ${D(l.amount).toFixed(2)}`);
	}
	entry(date, dt, ct, amount, type = "manual") {
		for (const a of [dt, ct]) assert.ok(a === "00" || ACCOUNTS.has(String(a)), `рахунку ${a} немає в плані`);
		this.lines.push({ date, dt: String(dt), ct: String(ct), amount: D(amount), type });
	}
	turnover(from, to) {
		const m = new Map();
		const add = (a, k, v) => (m.get(a) || m.set(a, { dt: D(0), ct: D(0) }).get(a))[k] = (m.get(a) || { dt: D(0), ct: D(0) })[k].plus(v);
		for (const l of this.lines) if ((!from || l.date >= from) && l.date <= to) (add(l.dt, "dt", l.amount), add(l.ct, "ct", l.amount));
		return m;
	}
	/** Сальдо (дебет — плюс) рахунків з указаними початками коду */
	balance(date, ...codes) {
		let s = D(0);
		for (const [a, v] of this.turnover(null, date)) if (codes.some((c) => a.startsWith(c))) s = s.plus(v.dt).minus(v.ct);
		return s.toFixed(2);
	}
	/** Закриття доходів і витрат на 791, а потім результату — на 441 / 442 */
	close(date) {
		for (const [a, v] of this.turnover(null, date)) {
			if (!/^[789]/.test(a) || a.startsWith("79")) continue;
			const s = v.dt.minus(v.ct);
			if (s.sign() > 0) this.entry(date, "791", a, s, "close");
			if (s.sign() < 0) this.entry(date, a, "791", s.neg(), "close");
		}
		const r = D(this.balance(date, "791")).neg();
		if (r.sign() > 0) this.entry(date, "791", "441", r, "close");
		if (r.sign() < 0) this.entry(date, "442", "791", r.neg(), "close");
		return r.toFixed(2);
	}
	/** Дані періоду для форми звітності; проводки закриття у звіт про результати не входять */
	data(from, to) {
		const bal = (date) => new Map([...this.turnover(null, date)].map(([a, v]) => [a, v.dt.minus(v.ct)]));
		const corr = this.lines.filter((l) => l.date >= from && l.date <= to && l.type !== "close");
		const dt = new Map();
		const ct = new Map();
		for (const l of corr) (dt.set(l.dt, (dt.get(l.dt) || D(0)).plus(l.amount)), ct.set(l.ct, (ct.get(l.ct) || D(0)).plus(l.amount)));
		return { closing: bal(to), opening: bal(new Date(Date.parse(from) - 86400000).toISOString().slice(0, 10)), turn: { dt, ct, corr } };
	}
	/** Рядки форми { код: значення }; контроль форми має сходитися */
	async form(code, from, to) {
		const f = FORMS.get(code);
		const r = await statements.computeColumn({ ...f, ...statements.checkDefinition(f) }, this.data(from, to));
		for (const c of r.checks) assert.ok(c.ok, `${code}: контроль ${c.code} = ${c.value}`);
		return Object.fromEntries([...r.values].map(([k, v]) => [k, v === null || v === undefined ? null : v.toFixed(2)]));
	}
	/** Дебет дорівнює кредиту, а баланс сходиться */
	async check(date) {
		let s = D(0);
		for (const v of this.turnover(null, date).values()) s = s.plus(v.dt).minus(v.ct);
		assert.strictEqual(s.toFixed(2), "0.00", "дебет не дорівнює кредиту");
		return this.form("ua_small_balance", `${date.slice(0, 4)}-01-01`, date);
	}
}

/** Значення нормативних параметрів пакета на дату */
const PARAMS = read("data/params.json");
function lookup(code, { date }) {
	const p = PARAMS.find((x) => x.code === code);
	const v = p && p.values.filter((x) => x.date_from <= date).sort((a, b) => (a.date_from < b.date_from ? 1 : -1))[0];
	return v && { value: v.value, date_from: v.date_from };
}
/** Заміна controllers/accounting/params для тестів: значення — з файлу пакета, формули — справжні */
const params = {
	lookup: async (c, x) => lookup(c, x),
	value: async (c, x) => (lookup(c, x) || {}).value,
	evaluate: (src, vars, ctx) => require("../../../../helpers/formula").evaluate(src, vars, { date: ctx.date, param: async (c, d) => (lookup(c, { date: d || ctx.date }) || {}).value }),
};

/* ═══ Змінні документів: лише те, що різниться у сценаріях ═══ */
const goods = (o) => ({ type: "goods", acc_stock: "", acc_cogs: "", acc_revenue: "", ...o });
const vars = {
	sale: ({ net, tax = "0", cogs, fee = "0", currency = "UAH", rate = "1" }) => ({ order: { id: 1, reference: "R1", client: 5, contract: 0, warehouse: 2, net_base: net, tax_base: tax, cogs, fees_base: fee, net_services_base: "0", tax_services_base: "0", goods_by: [goods({ net, tax })], cogs_by: [goods({ amount: cogs })], foreign: currency !== "UAH", rate, currency } }),
	refund: ({ net, tax = "0", cogs }) => ({ order: { id: 1, reference: "R1", client: 5, contract: 0, warehouse: 2, foreign: false, rate: "1", currency: "UAH" }, refund: { net_base: net, tax_base: tax, cogs, cogs_by: [goods({ amount: cogs })] } }),
	receipt: ({ amount, currency = "UAH", rate = "1" }) => ({ doc: { id: 10, number: "RCV-1", warehouse: 2, supplier: 3, amount, surplus: "0", shortage: "0", transit: false, by: [goods({ amount, surplus: "0", shortage: "0" })], foreign: currency !== "UAH", rate, currency } }),
	vat: (vat, sign = 1, o = {}) => ({ doc: { id: 7, number: "15", kind: sign > 0 ? "pn" : "rk", supplier: 3, receipt: 11, vat, sign, total: "0", flow: "sale", ...o } }),
	money: ({ amount, base = amount, currency = "UAH", type = "bank", party = "client", item = "sales", ...o }) => ({ op: { amount, amount_base: base, currency, account_type: type, account_type_to: "cash", item, party_type: party, client: party === "client" ? 5 : 0, supplier: party === "supplier" ? 3 : 0, employee: 0, contract: 0, order: 0, money_account: 1, money_account_to: 0, number: "OP-1", source: "manual", ...o } }),
	pay: ({ type, amount, cost = "admin" }) => ({ pay: { period: "2026-10", type, source: "cost", cost, department: 1, amount, negative: false, release: false } }),
};

module.exports = { Ledger, params, lookup, vars };
