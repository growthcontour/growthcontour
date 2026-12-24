"use strict";

/**
 * Митні декларації на імпорт (Облік → Запаси в обліку → Митні декларації).
 *
 *   <prefix>customs_declarations — номер і дата, надходження товарів, фактурна вартість у валюті й курс, митна вартість,
 *                                  мито, акциз, митні збори, податок на імпорт (ПДВ)
 * Мито, акциз і збори стають додатковими витратами надходження (inventory_landed_costs, id_customs): розподіляються на
 * товари за обліковою політикою і проводяться на розрахунки з митницею. Податок на імпорт — документ customs_vat:
 * податковий кредит на дату декларації; база = митна вартість + мито + акциз.
 * Сплата митниці — операція з грошима зі статтею "customs".
 * Право accounting.inventory.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { c: `\`${P}customs_declarations\``, lc: `\`${P}inventory_landed_costs\``, doc: `\`${P}products_stock_documents\``, wh: `\`${P}products_warehouses\``, s: `\`${P}products_suppliers\`` };
const { D } = money;
const PARTS = ["duty", "excise", "fee"];
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const inv = () => require("./inventory");

/** Суми декларації: порожні мито й податок рахуються за ставками; введені з декларації мають перевагу */
function compute(b, base) {
	const num = (k, req = false) => {
		const s = String(b[k] == null ? "" : b[k]).replace(",", ".").trim();
		if (s === "" && !req) return null;
		if (!money.isNumeric(s) || D(s).sign() < 0) throw httpErr(400, "inventory.e.customs_amount", { field: k });
		return D(s);
	};
	const value = num("value_cur", true);
	if (value.sign() <= 0) throw httpErr(400, "inventory.e.customs_amount", { field: "value_cur" });
	const currency = String(b.currency || base).toUpperCase();
	const rate = currency === base ? D(1) : num("rate", true);
	if (rate.sign() <= 0) throw httpErr(400, "inventory.e.customs_amount", { field: "rate" });
	const customs = num("customs_value") || value.times(rate).round(2);
	const pct = (k) => (num(k) || D(0)).div(100, 10);
	const duty = num("duty") || customs.times(pct("duty_rate")).round(2);
	const excise = num("excise") || D(0);
	const fee = num("fee") || D(0);
	const vat = num("vat") || customs.plus(duty).plus(excise).times(pct("vat_rate")).round(2);
	return { currency, value_cur: value.toString(), rate: rate.toString(), customs_value: customs.round(2).toString(), duty: duty.round(2).toString(), excise: excise.round(2).toString(), fee: fee.round(2).toString(), vat: vat.round(2).toString() };
}

async function list(req) {
	const oc = inv().orgClause(req, "c.id_organization");
	const [rows] = await pool.query(
		`SELECT c.*, d.number AS doc_number, d.external_number, d.id_supplier, s.name AS supplier FROM ${T.c} c JOIN ${T.doc} d ON d.id = c.id_document LEFT JOIN ${T.s} s ON s.id = d.id_supplier
		  WHERE 1 = 1${oc.sql} ORDER BY c.date_doc DESC, c.id DESC LIMIT 500`,
		oc.params
	);
	return {
		rows: rows.map((r) => ({
			id: Number(r.id), id_document: Number(r.id_document), doc_number: r.doc_number, external_number: r.external_number, supplier: r.supplier || "", id_supplier: r.id_supplier ? Number(r.id_supplier) : null, number: r.number, date: ymd(r.date_doc), currency: r.currency,
			...Object.fromEntries(["value_cur", "rate", "customs_value", "duty", "excise", "fee", "vat"].map((k) => [k, String(r[k])])), note: r.note || "",
		})),
	};
}

/** Перезаписати додаткові витрати декларації; старі рядки — на сторно */
async function writeCosts(conn, c, labels) {
	const posting = require("./posting");
	const [old] = await conn.query(`SELECT id FROM ${T.lc} WHERE id_customs = ?`, [c.id]);
	if (old.length) await conn.query(`DELETE FROM ${T.lc} WHERE id_customs = ?`, [c.id]);
	for (const o of old) await posting.enqueue(conn, "landed_cost", Number(o.id));
	if (!c.remove)
		for (const k of PARTS) {
			if (D(c[k]).isZero()) continue;
			const [r] = await conn.query(`INSERT INTO ${T.lc} SET ?, date_add = NOW(), date_edit = NOW()`, [
				{ id_document: c.id_document, id_organization: c.id_organization, id_customs: c.id, date_cost: c.date_doc, description: `${labels[k]} · ${c.number}`.slice(0, 255), amount: c[k], currency: c.base, amount_base: c[k], id_supplier: null, id_user: c.id_user },
			]);
			await posting.enqueue(conn, "landed_cost", Number(r.insertId));
		}
	await inv().markDocument(conn, c.id_document);
	await posting.enqueue(conn, "customs", c.id);
}

async function save(req, b, labels) {
	const number = String(b.number || "").trim().slice(0, 64);
	if (!number) throw httpErr(400, "inventory.e.customs_number");
	if (!isDate(b.date)) throw httpErr(400, "inventory.e.date");
	const base = await require("../orders/currency").getBase();
	// Без введеного курсу — офіційний (основний тип курсів) на дату декларації
	const code = String(b.currency || base).toUpperCase();
	if (code !== base && !String(b.rate == null ? "" : b.rate).trim()) b = { ...b, rate: (await require("../finance/rates").convert("1", code, base, b.date)).rate.toString() };
	const sums = compute(b, base);
	const [[doc]] = await pool.query(`SELECT d.id, d.type, d.status, w.id_organization FROM ${T.doc} d JOIN ${T.wh} w ON w.id = d.id_warehouse WHERE d.id = ?`, [Number(b.id_document)]);
	if (!doc || doc.type !== "receipt") throw httpErr(404, "inventory.e.document");
	if (doc.status !== "posted") throw httpErr(409, "inventory.e.not_posted");
	const org = Number(doc.id_organization) || Number(await require("../organizations/organizations").defaultId());
	inv().assertOrg(req, org);
	const periods = require("./periods");
	await periods.assertOpen(req, org, b.date);
	const idUser = Number(req.user.userId || req.user.id) || null;
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const row = { id_organization: org, id_document: Number(doc.id), number, date_doc: b.date, ...sums, note: String(b.note || "").trim().slice(0, 500) || null };
		let id = Number(b.id) || 0;
		if (id) {
			const [[cur]] = await conn.query(`SELECT * FROM ${T.c} WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "inventory.e.not_found");
			inv().assertOrg(req, cur.id_organization);
			await periods.assertOpen(req, cur.id_organization, ymd(cur.date_doc));
			await conn.query(`UPDATE ${T.c} SET ?, date_edit = NOW() WHERE id = ?`, [row, id]);
			if (Number(cur.id_document) !== row.id_document) await inv().markDocument(conn, cur.id_document);
		} else id = Number((await conn.query(`INSERT INTO ${T.c} SET ?, id_user = ?, date_add = NOW(), date_edit = NOW()`, [row, idUser]))[0].insertId);
		await writeCosts(conn, { ...row, id, base, id_user: idUser }, labels);
		await conn.commit();
		return { id };
	} catch (e) {
		await conn.rollback().catch(() => {});
		if (e.code === "ER_DUP_ENTRY") throw httpErr(409, "inventory.e.customs_duplicate");
		throw e;
	} finally {
		conn.release();
	}
}
async function remove(req, id) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[cur]] = await conn.query(`SELECT * FROM ${T.c} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!cur) throw httpErr(404, "inventory.e.not_found");
		inv().assertOrg(req, cur.id_organization);
		await require("./periods").assertOpen(req, cur.id_organization, ymd(cur.date_doc));
		await writeCosts(conn, { id: Number(cur.id), id_document: Number(cur.id_document), remove: true });
		await conn.query(`DELETE FROM ${T.c} WHERE id = ?`, [cur.id]);
		await conn.commit();
		return {};
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/** Податок на імпорт за період (дати включно) — для податкових звітів пакетів країн */
async function vatTotal(idOrg, from, to) {
	const [[r]] = await pool.query(`SELECT COALESCE(SUM(vat), 0) AS v FROM ${T.c} WHERE id_organization = ? AND date_doc >= ? AND date_doc <= ?`, [Number(idOrg), from, to]);
	return D((r && r.v) || 0);
}

require("./posting").registerProvider("customs", {
	docTypes: ["customs_vat"],
	async load(id) {
		const [[c]] = await pool.query(`SELECT * FROM ${T.c} WHERE id = ?`, [Number(id)]);
		if (!c || D(c.vat).isZero()) return [];
		const d = ymd(c.date_doc);
		return [{ doc_type: "customs_vat", ref: String(c.id), id_organization: Number(c.id_organization), date: d, date_doc: d, description: c.number, vars: { customs: { id: Number(c.id), number: c.number, value: String(c.customs_value), duty: String(c.duty), excise: String(c.excise), fee: String(c.fee), vat: String(c.vat) } } }];
	},
	async list(from, to, idOrg) {
		const [rows] = await pool.query(`SELECT id FROM ${T.c} WHERE date_doc >= ? AND date_doc <= ?${idOrg ? " AND id_organization = ?" : ""}`, idOrg ? [from, to, idOrg] : [from, to]);
		return rows.map((r) => Number(r.id));
	},
});

module.exports = { compute, list, save, remove, vatTotal };
