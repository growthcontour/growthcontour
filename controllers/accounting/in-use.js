"use strict";

/**
 * Малоцінні та швидкозношувані предмети в експлуатації — кількісний облік після видачі зі складу.
 *
 * Документ складу "Видача у використання" (issue) списує вартість у витрати за призначенням. Для товарів типу low_value
 * він додає позиції в реєстр: що, скільки, кому видано (МВО, підрозділ). Вартість на балансі вже нульова, реєстр зберігає
 * кількість і ціну видачі, доки предмет не спишуть.
 *
 *   <prefix>inventory_in_use       — позиція: документ видачі, товар, видано, залишилось, ціна, МВО, підрозділ, дата;
 *                                    id_parent — позиція, з якої предмети передано
 *   <prefix>inventory_in_use_moves — рух: writeoff (непридатні, з причиною), transfer (іншому МВО / підрозділу)
 *
 * Скасування видачі можливе, поки предмети не списано і не передано.
 * Право accounting.assets: view — реєстр; edit — передача і списання; delete — скасування руху.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const { D, isNumeric } = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { u: `\`${P}inventory_in_use\``, m: `\`${P}inventory_in_use_moves\``, p: `\`${P}products\``, pd: `\`${P}products_description\``, usr: `\`${P}users\``, dep: `\`${P}company_departments\``, doc: `\`${P}products_stock_documents\``, wh: `\`${P}products_warehouses\`` };
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const userId = (req) => Number(req && req.user && (req.user.userId || req.user.id)) || null;
const assets = () => require("./assets");

/** Видачу проведено (у транзакції документа): предмети — у реєстр */
async function issued(conn, doc, items) {
	const ids = [...new Set(items.map((i) => Number(i.id_product)))];
	const [low] = await conn.query(`SELECT id FROM ${T.p} WHERE id IN (?) AND accounting_type = 'low_value'`, [ids]);
	const set = new Set(low.map((x) => Number(x.id)));
	const list = items.filter((i) => set.has(Number(i.id_product)));
	if (!list.length) return 0;
	const [[wh]] = await conn.query(`SELECT id_organization FROM ${T.wh} WHERE id = ?`, [doc.id_warehouse]);
	const org = (wh && Number(wh.id_organization)) || Number(await require("../organizations/organizations").defaultId());
	await conn.query(`INSERT INTO ${T.u} (id_organization, id_document, id_product, id_variant, qty, qty_left, id_employee, id_department, date_issue, date_add) VALUES ?`, [
		list.map((i) => [org, doc.id, i.id_product, i.id_variant || 0, i.qty, i.qty, doc.id_employee || null, doc.id_department || null, ymd(doc.date_document), new Date()]),
	]);
	return list.length;
}
/** Видачу скасовано: позиції прибираються, якщо з ними ще нічого не робили */
async function cancelled(conn, idDocument) {
	const [rows] = await conn.query(`SELECT id, qty, qty_left FROM ${T.u} WHERE id_document = ? FOR UPDATE`, [Number(idDocument)]);
	if (rows.some((r) => !D(r.qty).eq(r.qty_left))) throw httpErr(409, "catalog.stock.e.in_use_moved");
	if (rows.length) await conn.query(`DELETE FROM ${T.u} WHERE id_document = ?`, [Number(idDocument)]);
}

async function list(req, f = {}) {
	const where = ["1 = 1"];
	const params = [];
	if (f.id_organization) (where.push("u.id_organization = ?"), params.push(Number(f.id_organization)));
	if (f.id_department) (where.push("u.id_department = ?"), params.push(Number(f.id_department)));
	if (f.id_employee) (where.push("u.id_employee = ?"), params.push(Number(f.id_employee)));
	if (!f.all) where.push("u.qty_left > 0");
	const s = String(f.search || "").trim();
	if (s) {
		const like = `%${s.replace(/[\\%_]/g, "\\$&")}%`;
		where.push(`(p.sku LIKE ? OR EXISTS (SELECT 1 FROM ${T.pd} x WHERE x.id_product = p.id AND x.name LIKE ?))`);
		params.push(like, like);
	}
	const oc = assets().orgClause(req, "u.id_organization");
	const [rows] = await pool.query(
		`SELECT u.*, p.sku, (SELECT x.name FROM ${T.pd} x WHERE x.id_product = p.id AND x.name <> '' ORDER BY x.id_lang = ? DESC, x.id_lang LIMIT 1) AS name, d.number,
		        NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), '') AS employee, dp.name AS department,
		        (SELECT SUM(-v.amount) / NULLIF(SUM(-v.qty), 0) FROM \`${P}inventory_valuation\` v WHERE v.ref_type = 'stock_document' AND v.ref_id = u.id_document AND v.id_product = u.id_product AND v.id_variant = u.id_variant) AS price
		   FROM ${T.u} u JOIN ${T.p} p ON p.id = u.id_product LEFT JOIN ${T.doc} d ON d.id = u.id_document LEFT JOIN ${T.usr} e ON e.id = u.id_employee LEFT JOIN ${T.dep} dp ON dp.id = u.id_department
		  WHERE ${where.join(" AND ")}${oc.sql} ORDER BY employee, name, u.id LIMIT 2000`,
		[Number(req.user && req.user.id_lang) || 0, ...params, ...oc.params]
	);
	let total = D(0);
	const out = rows.map((r) => {
		const sum = r.price == null ? null : D(r.price).times(r.qty_left).round(2);
		if (sum) total = total.plus(sum);
		return {
			id: Number(r.id), id_document: r.id_document ? Number(r.id_document) : null, number: r.number || "", sku: r.sku || "", name: r.name || `#${r.id_product}`, qty: String(r.qty), qty_left: String(r.qty_left),
			price: r.price == null ? null : D(r.price).round(2).toString(), sum: sum ? sum.toString() : null, employee: r.employee || "", department: r.department || "", date: ymd(r.date_issue),
		};
	});
	return { rows: out, total: total.toString() };
}
async function moves(req, id) {
	const [[u]] = await pool.query(`SELECT id, id_organization FROM ${T.u} WHERE id = ?`, [Number(id)]);
	if (!u) throw httpErr(404, "fa.e.not_found");
	assets().assertOrg(req, u.id_organization);
	const [rows] = await pool.query(
		`SELECT m.*, NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), '') AS employee, d.name AS department FROM ${T.m} m LEFT JOIN ${T.u} t ON t.id = m.id_target LEFT JOIN ${T.usr} e ON e.id = t.id_employee LEFT JOIN ${T.dep} d ON d.id = t.id_department
		  WHERE m.id_in_use = ? ORDER BY m.date_move, m.id`,
		[u.id]
	);
	return { rows: rows.map((m) => ({ id: Number(m.id), type: m.type, qty: String(m.qty), date: ymd(m.date_move), reason: m.reason || "", to: [m.employee, m.department].filter(Boolean).join(", ") })) };
}

/** Списати непридатні або передати іншому МВО / підрозділу */
async function move(req, b) {
	if (!["writeoff", "transfer"].includes(b.type)) throw httpErr(400, "fa.e.event_type");
	if (!isDate(b.date)) throw httpErr(400, "fa.e.date");
	const s = String(b.qty == null ? "" : b.qty).replace(",", ".").trim();
	if (!isNumeric(s) || D(s).sign() <= 0) throw httpErr(400, "fa.e.use_qty");
	const reason = String(b.reason || "").trim().slice(0, 500) || null;
	if (b.type === "writeoff" && !reason) throw httpErr(400, "fa.e.use_reason");
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[u]] = await conn.query(`SELECT * FROM ${T.u} WHERE id = ? FOR UPDATE`, [Number(b.id)]);
		if (!u) throw httpErr(404, "fa.e.not_found");
		assets().assertOrg(req, u.id_organization);
		if (D(s).gt(u.qty_left)) throw httpErr(409, "fa.e.use_left", { n: D(u.qty_left).toString() });
		if (b.date < ymd(u.date_issue)) throw httpErr(400, "fa.e.use_date");
		let target = null;
		if (b.type === "transfer") {
			const emp = Number(b.id_employee) || null;
			const dep = Number(b.id_department) || null;
			if (emp === (Number(u.id_employee) || null) && dep === (Number(u.id_department) || null)) throw httpErr(400, "fa.e.transfer");
			const [r] = await conn.query(`INSERT INTO ${T.u} SET ?, date_add = NOW()`, [
				{ id_organization: u.id_organization, id_document: u.id_document, id_parent: u.id, id_product: u.id_product, id_variant: u.id_variant, qty: s, qty_left: s, id_employee: emp, id_department: dep, date_issue: b.date },
			]);
			target = Number(r.insertId);
		}
		await conn.query(`UPDATE ${T.u} SET qty_left = qty_left - ? WHERE id = ?`, [s, u.id]);
		const [m] = await conn.query(`INSERT INTO ${T.m} SET ?, date_add = NOW()`, [{ id_in_use: u.id, type: b.type, qty: s, date_move: b.date, reason, id_target: target, id_user: userId(req) }]);
		await conn.commit();
		return { id: Number(m.insertId) };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}
/** Скасувати рух: предмети повертаються на попередню позицію (передані — якщо з ними ще нічого не робили) */
async function undo(req, id) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[m]] = await conn.query(`SELECT * FROM ${T.m} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!m) throw httpErr(404, "fa.e.not_found");
		const [[u]] = await conn.query(`SELECT * FROM ${T.u} WHERE id = ? FOR UPDATE`, [m.id_in_use]);
		assets().assertOrg(req, u.id_organization);
		if (m.id_target) {
			const [[t]] = await conn.query(`SELECT * FROM ${T.u} WHERE id = ? FOR UPDATE`, [m.id_target]);
			if (t && !D(t.qty).eq(t.qty_left)) throw httpErr(409, "fa.e.use_moved");
		}
		await conn.query(`DELETE FROM ${T.m} WHERE id = ?`, [m.id]);
		if (m.id_target) await conn.query(`DELETE FROM ${T.u} WHERE id = ?`, [m.id_target]);
		await conn.query(`UPDATE ${T.u} SET qty_left = qty_left + ? WHERE id = ?`, [m.qty, u.id]);
		await conn.commit();
		return {};
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

module.exports = { issued, cancelled, list, moves, move, undo };
