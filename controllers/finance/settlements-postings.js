"use strict";

/**
 * Проведення ручних документів взаєморозрахунків (джерело settlement, controllers/finance/settlements.js):
 *   взаємозалік        → debt_offset:    debt.dt_* — чий борг перед нами більшає (або наш перед ним меншає), debt.ct_* — навпаки
 *   списання боргу     → debt_writeoff:  безнадійна дебіторка; debt.reserve — за рахунок резерву сумнівних боргів, debt.expense — у витрати
 *                        payable_writeoff: кредиторка, яку вже не вимагатимуть, — дохід
 *   претензії і штрафи → claim_issued:   ми вимагаємо від контрагента; claim_received: ми визнали вимогу контрагента
 * Коригування і початкові залишки не проводяться: це виправлення регістру, бухгалтерські залишки вносяться ручною операцією.
 * Сума — у базовій валюті за курсом на дату документа. Частина за рахунок резерву фіксується під час створення (meta.reserve).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { s: `\`${P}settlements\``, q: `\`${P}accounting_outbox\``, led: `\`${P}accounting_ledgers\``, b: `\`${P}accounting_balances\``, acc: `\`${P}accounting_accounts\`` };
const { D } = money;
const KINDS = ["offset", "writeoff", "claim"];
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const metaOf = (v) => (v && typeof v === "object" ? v : JSON.parse(v || "{}") || {});

async function toBase(amount, currency, date) {
	const base = await require("../orders/currency").getBase();
	if (currency === base) return D(amount);
	return D((await require("./rates").convert(String(amount), currency, base, date)).amount);
}

/** Скільки резерву сумнівних боргів вільно на дату: залишок рахунку резерву мінус списання, що ще не проведені */
async function freeReserve(idOrg, date) {
	const s = await require("../accounting/closing").getSettings(idOrg);
	if (!s.account_reserve) return D(0);
	const [[l]] = await pool.query(`SELECT id, id_chart FROM ${T.led} WHERE id_organization = ? AND is_primary = 1 LIMIT 1`, [Number(idOrg)]);
	if (!l || !l.id_chart) return D(0);
	const [[b]] = await pool.query(
		`SELECT COALESCE(SUM(b.ct_amount - b.dt_amount), 0) AS bal FROM ${T.b} b JOIN ${T.acc} a ON a.id = b.id_account WHERE b.id_ledger = ? AND b.period <= ? AND a.id_chart = ? AND a.code = ?`,
		[l.id, `${date.slice(0, 7)}-01`, l.id_chart, s.account_reserve]
	);
	const [wait] = await pool.query(`SELECT s.meta FROM ${T.s} s JOIN ${T.q} q ON q.source_type = 'settlement' AND q.source_id = s.id AND q.status = 'pending' WHERE s.id_organization = ? AND s.kind = 'writeoff'`, [Number(idOrg)]);
	const left = wait.reduce((a, r) => a.minus(metaOf(r.meta).reserve || 0), D(b.bal));
	return left.sign() > 0 ? left : D(0);
}

const side = (r, k) => ({ [`${k}_type`]: r.party_type, [`${k}_client`]: r.party_type === "client" ? Number(r.id_party) : null, [`${k}_supplier`]: r.party_type === "supplier" ? Number(r.id_party) : null, [`${k}_contract`]: Number(r.id_contract) || null });

/** Рядок регістру → документ проведення; pair — другий бік взаємозаліку */
function docOf(r, pair, base, { reserveAccount = "", foreign = false } = {}) {
	const plus = D(r.amount).sign() > 0;
	const debt = { id: Number(r.id), document: r.document || "", currency: r.currency, foreign, amount_cur: D(r.amount).abs().toString(), amount: base.toString(), rate: base.div(D(r.amount).abs(), 10).toString(), ...side(r, "party") };
	let type;
	if (r.kind === "offset") {
		if (!pair) return null;
		type = "debt_offset";
		Object.assign(debt, plus ? { ...side(r, "dt"), ...side(pair, "ct") } : { ...side(pair, "dt"), ...side(r, "ct") });
	} else if (r.kind === "writeoff") {
		type = plus ? "payable_writeoff" : "debt_writeoff";
		const m = metaOf(r.meta);
		const reserve = plus ? D(0) : money.min(D(m.reserve || 0), base);
		Object.assign(debt, { basis: m.basis || "", reserve_account: reserveAccount, reserve: reserve.toString(), expense: plus ? "0" : base.minus(reserve).toString() });
	} else type = plus ? "claim_issued" : "claim_received";
	const d = ymd(r.doc_date);
	return { doc_type: type, ref: String(r.id), id_organization: Number(r.id_organization), date: d, date_doc: d, description: [r.document, r.description].filter(Boolean).join(" · "), vars: { debt } };
}

require("../accounting/posting").registerProvider("settlement", {
	docTypes: ["debt_offset", "debt_writeoff", "payable_writeoff", "claim_issued", "claim_received"],
	async load(id) {
		const [[r]] = await pool.query(`SELECT * FROM ${T.s} WHERE id = ? AND source = 'manual'`, [Number(id)]);
		// Взаємозалік — одна операція на пару записів: проводить перший з них (":a")
		if (!r || !KINDS.includes(r.kind) || !String(r.source_ref).endsWith(":a")) return [];
		let pair = null;
		if (r.kind === "offset") [[pair]] = await pool.query(`SELECT * FROM ${T.s} WHERE source = 'manual' AND source_ref = ?`, [String(r.source_ref).replace(/:a$/, ":b")]);
		const doc = docOf(r, pair, (await toBase(D(r.amount).abs().toString(), r.currency, ymd(r.doc_date))).round(2), {
			reserveAccount: (await require("../accounting/closing").getSettings(r.id_organization)).account_reserve,
			foreign: r.currency !== (await require("../orders/currency").getBase()),
		});
		return doc ? [doc] : [];
	},
	async list(from, to, idOrg) {
		const [rows] = await pool.query(
			`SELECT id FROM ${T.s} WHERE source = 'manual' AND kind IN (?) AND source_ref LIKE '%:a' AND doc_date >= ? AND doc_date <= ?${idOrg ? " AND id_organization = ?" : ""}`,
			idOrg ? [KINDS, from, to, idOrg] : [KINDS, from, to]
		);
		return rows.map((r) => Number(r.id));
	},
});

module.exports = { KINDS, toBase, freeReserve, docOf };
