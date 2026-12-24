"use strict";

/**
 * Валютні аванси — немонетарна стаття: за курсом на дату авансу визнається оплачена ним частина надходження чи продажу,
 * а сам аванс не переоцінюється на кінець місяця (облікова політика, fx.advances = non_monetary; переоцінка — closing.fxCalc).
 *
 * Аванси й борги зіставляються за регістром взаєморозрахунків: контрагент × організація × валюта, у порядку дат.
 * Оплата замовлення закриває лише це замовлення; решта — FIFO. Сума авансу в базовій валюті — з операції з грошима.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { s: `\`${P}settlements\``, m: `\`${P}money_operations\`` };
const { D } = money;
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);

/**
 * rows — рух боргу в порядку дат: { key, amount (+ документ, − оплата), base (сума оплати в базовій валюті), tag (замовлення) }.
 * → для документа key: { total, covered, base } — скільки оплачено авансом і скільки це в базовій валюті.
 */
function cover(rows, key) {
	const open = []; // непогашені документи { tag, cur }
	const adv = []; // невикористані аванси { tag, cur, base }
	for (const r of rows) {
		let left = D(r.amount);
		if (left.sign() < 0) {
			left = left.neg();
			const total = left;
			for (const own of [true, false]) {
				if (!own && r.tag) break;
				for (const o of open) {
					if (left.isZero()) break;
					if (o.cur.isZero() || (own && (!r.tag || o.tag !== r.tag))) continue;
					const use = money.min(left, o.cur);
					o.cur = o.cur.minus(use);
					left = left.minus(use);
				}
			}
			if (left.sign() > 0) adv.push({ tag: r.tag || null, cur: left, base: r.base == null ? null : D(r.base).times(left).div(total, 10) });
			continue;
		}
		let covered = D(0);
		let base = D(0);
		const total = left;
		for (const own of [true, false])
			for (const a of adv) {
				if (left.isZero()) break;
				if (a.cur.isZero() || (own ? !a.tag || a.tag !== r.tag : a.tag)) continue;
				const use = money.min(left, a.cur);
				if (a.base !== null) {
					const part = a.base.times(use).div(a.cur, 10);
					a.base = a.base.minus(part);
					base = base.plus(part);
					covered = covered.plus(use);
				}
				a.cur = a.cur.minus(use);
				left = left.minus(use);
			}
		if (left.sign() > 0) open.push({ tag: r.tag || null, cur: left });
		if (r.key === key) return { total, covered, base };
	}
	return null;
}

/** Покриття документа авансами: source — "order" | "stock", ref — id. null — документа в регістрі немає або авансів не було */
async function coverOf(source, ref) {
	const [[doc]] = await pool.query(`SELECT * FROM ${T.s} WHERE source = ? AND source_ref = ?`, [source, String(ref)]);
	if (!doc) return null;
	const [rows] = await pool.query(
		`SELECT s.source, s.source_ref, s.amount, s.entity, s.id_entity, m.amount AS m_amount, m.amount_base, m.entity AS m_entity, m.id_entity AS m_id
		   FROM ${T.s} s LEFT JOIN ${T.m} m ON s.source = 'money' AND m.id = s.id_entity
		  WHERE s.party_type = ? AND s.id_party = ? AND s.id_organization = ? AND s.currency = ? AND s.doc_date <= ? ORDER BY s.doc_date, s.source = 'money' DESC, s.id`,
		[doc.party_type, doc.id_party, doc.id_organization, doc.currency, ymd(doc.doc_date)]
	);
	const sign = doc.party_type === "supplier" ? -1 : 1;
	const list = rows.map((r) => ({
		key: `${r.source}:${r.source_ref}`,
		amount: D(r.amount).times(sign),
		base: r.source === "money" && r.amount_base != null && D(r.m_amount || 0).sign() > 0 ? String(r.amount_base) : null,
		tag: r.source === "money" ? (r.m_entity === "order" ? `order:${r.m_id}` : null) : r.entity === "order" ? `order:${r.id_entity}` : null,
	}));
	const c = cover(list, `${source}:${ref}`);
	return c && c.covered.sign() > 0 ? c : null;
}

/** Курс документа: оплачена авансом частина — за курсом авансу, решта — за курсом rate */
function blend(c, rate) {
	return c ? c.base.plus(c.total.minus(c.covered).times(rate)).div(c.total, 10) : D(rate);
}
const active = (policy) => !policy.settings || policy.settings.fx.advances !== "monetary";

/** Змінилась валютна оплата: документи контрагента з цієї дати рахуються заново */
async function touch(conn, op, party) {
	const base = await require("../orders/currency").getBase();
	if (!party || !op.currency || op.currency === base) return;
	const [rows] = await conn.query(
		`SELECT source, source_ref FROM ${T.s} WHERE party_type = ? AND id_party = ? AND id_organization = ? AND currency = ? AND doc_date >= ? AND source IN ('order', 'stock') LIMIT 500`,
		[party.type, party.id, op.id_organization, op.currency, ymd(op.op_date)]
	);
	for (const r of rows) {
		if (r.source === "order") await require("../accounting/posting").enqueue(conn, "order", Number(r.source_ref));
		else await require("../accounting/inventory").markDocument(conn, Number(r.source_ref));
	}
}

module.exports = { cover, coverOf, blend, active, touch };
