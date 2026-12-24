"use strict";

/**
 * Комісійна торгівля: звіти комісіонера (Облік → Запаси в обліку → Комісія).
 *
 *   <prefix>commission_reports       — звіт за період і складом: продано, винагорода, ПДВ; direction:
 *       issued   — ми комісіонер: товари комітента (склад consigned). Продаж іде у дохід і одразу вираховується з доходу як
 *                  борг комітенту; наша винагорода зменшує цей борг
 *       received — ми комітент: наші товари в комісіонера (склад consignee). Його продажі — замовлення з цього складу на
 *                  комісіонера; винагорода — наші витрати на збут, комісіонер утримує її з боргу за товари
 *   <prefix>commission_reports_items — рядки за рухами складу; рух потрапляє лише в один звіт (унікальний id_movement),
 *                  повернення після звіту — рядок зі знаком мінус у наступному звіті
 * Суми рядка — частка рядка замовлення в його підсумку (зі знижкою і податком) у базовій валюті.
 * Податок комітента (issued) нараховується, лише якщо він платник; рахунок для цього податку — у правилах проведення.
 * Право accounting.inventory.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { r: `\`${P}commission_reports\``, i: `\`${P}commission_reports_items\``, wh: `\`${P}products_warehouses\``, mv: `\`${P}products_stock_movements\``, o: `\`${P}orders\``, oi: `\`${P}orders_items\``, s: `\`${P}products_suppliers\``, c: `\`${P}clients\``, p: `\`${P}products\``, pd: `\`${P}products_description\`` };
const DIRECTION = { consigned: "issued", consignee: "received" };
const { D } = money;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const inv = () => require("./inventory");

/** Ціна одиниці проданого: { "замовлення:товар:варіант": { gross, vat } } у базовій валюті */
function unitPrices(orders, items) {
	const out = new Map();
	const byOrder = new Map();
	for (const i of items) byOrder.set(Number(i.id_order), [...(byOrder.get(Number(i.id_order)) || []), i]);
	for (const o of orders) {
		const list = byOrder.get(Number(o.id)) || [];
		// Базова сума продажу ділиться між рядками й доставкою пропорційно їхнім сумам — як у проведенні замовлення
		const all = list.reduce((a, i) => a.plus(i.total || 0), D(o.total_shipping || 0));
		if (all.sign() <= 0) continue;
		const rate = D(o.total).sign() > 0 && D(o.total_base).sign() > 0 ? D(o.total_base).div(o.total, 10) : D(o.currency_rate || 1);
		const sums = new Map();
		for (const i of list) {
			const k = `${o.id}:${i.id_product}:${Number(i.id_variant) || 0}`;
			const x = sums.get(k) || { total: D(0), qty: D(0) };
			sums.set(k, { total: x.total.plus(i.total || 0), qty: x.qty.plus(i.quantity || 0) });
		}
		for (const [k, x] of sums) {
			if (x.qty.sign() <= 0) continue;
			const share = x.total.div(all, 12).times(rate).div(x.qty, 12);
			out.set(k, { gross: D(o.total).times(share), vat: D(o.total_tax || 0).times(share) });
		}
	}
	return out;
}
/** Рядки звіту з рухів складу; рух без рядка замовлення (комплект, змінене замовлення) — у missing */
function linesOf(moves, prices) {
	const lines = [];
	const missing = [];
	for (const m of moves) {
		const u = prices.get(`${m.ref_id}:${m.id_product}:${Number(m.id_variant) || 0}`);
		if (!u) {
			missing.push(m);
			continue;
		}
		const qty = D(m.qty).neg();
		lines.push({ id_movement: Number(m.id), id_order: Number(m.ref_id), id_product: Number(m.id_product), id_variant: Number(m.id_variant) || 0, date: ymd(m.date_add), qty: qty.toString(), gross: u.gross.times(qty).round(2).toString(), vat: u.vat.times(qty).round(2).toString() });
	}
	return { lines, missing };
}
/** Підсумки: винагорода — введена або відсоток від проданого (з ПДВ); її ПДВ — введений або виділений за ставкою */
function compute(lines, b) {
	const num = (k) => {
		const s = String(b[k] == null ? "" : b[k]).replace(",", ".").trim();
		if (s === "") return null;
		if (!money.isNumeric(s) || (["percent", "vat_rate"].includes(k) && (D(s).sign() < 0 || D(s).gt(100)))) throw httpErr(400, "inventory.e.commission_amount");
		return D(s);
	};
	const sum = (k) => lines.reduce((a, l) => a.plus(l[k]), D(0));
	const gross = sum("gross").round(2);
	const vat = b.party_vat ? sum("vat").round(2) : D(0);
	const percent = num("percent");
	const commission = (num("commission") || gross.times(percent || 0).div(100, 10)).round(2);
	const rate = num("vat_rate") || D(0);
	const cvat = (num("commission_vat") || commission.times(rate).div(rate.plus(100), 10)).round(2);
	// Винагорода одного знака з продажами і не більша за них; податок — частина винагороди
	if (commission.sign() * gross.sign() < 0 || commission.abs().gt(gross.abs()) || cvat.sign() * commission.sign() < 0 || cvat.abs().gt(commission.abs())) throw httpErr(400, "inventory.e.commission_amount");
	return { gross: gross.toString(), vat: vat.toString(), percent: percent ? percent.toString() : null, commission: commission.toString(), commission_vat: cvat.toString() };
}

async function warehouse(req, id) {
	const [[w]] = await pool.query(`SELECT id, name, type, id_organization, id_supplier, commission_percent FROM ${T.wh} WHERE id = ? AND deleted_at IS NULL`, [Number(id)]);
	if (!w || !DIRECTION[w.type]) throw httpErr(404, "inventory.e.commission_warehouse");
	w.id_organization = Number(w.id_organization) || Number(await require("../organizations/organizations").defaultId());
	inv().assertOrg(req, w.id_organization);
	return w;
}
/** Продажі зі складу за період, що ще не у звітах (except — звіт, який змінюють) */
async function collect(req, b) {
	if (!isDate(b.from) || !isDate(b.to) || b.from > b.to) throw httpErr(400, "inventory.e.date");
	const w = await warehouse(req, b.id_warehouse);
	const [moves] = await pool.query(
		`SELECT m.id, m.ref_id, m.id_product, m.id_variant, m.qty, m.date_add FROM ${T.mv} m
		   LEFT JOIN ${T.i} x ON x.id_movement = m.id AND x.id_report <> ?
		  WHERE m.id_warehouse = ? AND m.field = 'on_hand' AND m.ref_type = 'order' AND m.date_add >= ? AND m.date_add < DATE_ADD(?, INTERVAL 1 DAY) AND x.id_movement IS NULL
		  ORDER BY m.date_add, m.id LIMIT 20000`,
		[Number(b.id) || 0, w.id, b.from, b.to]
	);
	const ids = [...new Set(moves.map((m) => Number(m.ref_id)))];
	const [orders] = ids.length ? await pool.query(`SELECT id, reference, id_client, id_client_org, total, total_base, total_tax, total_shipping, currency_rate FROM ${T.o} WHERE id IN (?)`, [ids]) : [[]];
	const [items] = ids.length ? await pool.query(`SELECT id_order, id_product, id_variant, quantity, total FROM ${T.oi} WHERE id_order IN (?) AND id_product IS NOT NULL`, [ids]) : [[]];
	// Знаменник розподілу — усі рядки замовлення, зокрема без товару каталогу
	const [rest] = ids.length ? await pool.query(`SELECT id_order, 0 AS id_product, 0 AS id_variant, SUM(quantity) AS quantity, SUM(total) AS total FROM ${T.oi} WHERE id_order IN (?) AND id_product IS NULL GROUP BY id_order`, [ids]) : [[]];
	const { lines, missing } = linesOf(moves, unitPrices(orders, [...items, ...rest]));
	if (missing.length) {
		const o = orders.find((x) => Number(x.id) === Number(missing[0].ref_id));
		throw httpErr(409, "inventory.e.commission_missing", { order: (o && o.reference) || `#${missing[0].ref_id}` });
	}
	const clients = [...new Set(orders.map((o) => Number(o.id_client_org || o.id_client) || 0))];
	return { w, direction: DIRECTION[w.type], lines, clients };
}
/** Попередній розрахунок для форми */
async function preview(req, b) {
	const { w, direction, lines } = await collect(req, b);
	const pct = b.percent == null || b.percent === "" ? w.commission_percent : b.percent;
	return { direction, count: lines.length, ...compute(lines, { ...b, percent: pct }) };
}

async function list(req) {
	const oc = inv().orgClause(req, "r.id_organization");
	const [rows] = await pool.query(
		`SELECT r.*, w.name AS warehouse, IF(r.direction = 'issued', s.name, COALESCE(NULLIF(c.display_name, ''), CONCAT('#', r.id_party))) AS party
		   FROM ${T.r} r JOIN ${T.wh} w ON w.id = r.id_warehouse LEFT JOIN ${T.s} s ON r.direction = 'issued' AND s.id = r.id_party LEFT JOIN ${T.c} c ON r.direction = 'received' AND c.id = r.id_party
		  WHERE 1 = 1${oc.sql} ORDER BY r.date_doc DESC, r.id DESC LIMIT 500`,
		oc.params
	);
	const [whs] = await pool.query(`SELECT id, name, type, commission_percent, id_organization FROM ${T.wh} WHERE deleted_at IS NULL AND type IN (?) ORDER BY name`, [Object.keys(DIRECTION)]);
	const orgs = req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
	return {
		rows: rows.map(row),
		warehouses: whs.filter((w) => !orgs || !w.id_organization || orgs.includes(Number(w.id_organization))).map((w) => ({ id: Number(w.id), name: w.name, direction: DIRECTION[w.type], percent: w.commission_percent == null ? "" : String(w.commission_percent) })),
	};
}
const row = (r) => ({
	id: Number(r.id), number: r.number, date: ymd(r.date_doc), from: ymd(r.date_from), to: ymd(r.date_to), direction: r.direction, id_warehouse: Number(r.id_warehouse), warehouse: r.warehouse || "", id_party: Number(r.id_party), party: r.party || "",
	party_vat: !!Number(r.party_vat), percent: r.percent == null ? "" : String(r.percent), vat_rate: r.vat_rate == null ? "" : String(r.vat_rate), note: r.note || "", ...Object.fromEntries(["gross", "vat", "commission", "commission_vat"].map((k) => [k, String(r[k])])),
});

async function save(req, b) {
	if (!isDate(b.date)) throw httpErr(400, "inventory.e.date");
	const c = await collect(req, b);
	if (b.date < b.to) throw httpErr(400, "inventory.e.commission_date");
	if (!c.lines.length) throw httpErr(409, "inventory.e.commission_empty");
	if (c.direction === "received" && (c.clients.length !== 1 || !c.clients[0])) throw httpErr(409, "inventory.e.commission_clients");
	const party = c.direction === "issued" ? Number(c.w.id_supplier) || 0 : c.clients[0];
	if (!party) throw httpErr(409, "inventory.e.commission_party");
	const org = c.w.id_organization;
	const periods = require("./periods");
	await periods.assertOpen(req, org, b.date);
	const sums = compute(c.lines, b);
	const vatRate = String(b.vat_rate == null ? "" : b.vat_rate).replace(",", ".").trim();
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const data = {
			id_organization: org, id_warehouse: c.w.id, direction: c.direction, id_party: party, date_doc: b.date, date_from: b.from, date_to: b.to, party_vat: b.party_vat ? 1 : 0, vat_rate: vatRate === "" ? null : vatRate, ...sums,
			currency: await require("../orders/currency").getBase(), note: String(b.note || "").trim().slice(0, 500) || null,
		};
		const number = String(b.number || "").trim().slice(0, 64);
		let id = Number(b.id) || 0;
		if (id) {
			const [[cur]] = await conn.query(`SELECT * FROM ${T.r} WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "inventory.e.not_found");
			inv().assertOrg(req, cur.id_organization);
			await periods.assertOpen(req, cur.id_organization, ymd(cur.date_doc));
			data.number = number || cur.number;
			await conn.query(`UPDATE ${T.r} SET ?, date_edit = NOW() WHERE id = ?`, [data, id]);
			await conn.query(`DELETE FROM ${T.i} WHERE id_report = ?`, [id]);
		} else {
			const idUser = Number(req.user.userId || req.user.id) || null;
			id = Number((await conn.query(`INSERT INTO ${T.r} SET ?, id_user = ?, date_add = NOW(), date_edit = NOW()`, [{ ...data, number }, idUser]))[0].insertId);
			data.number = number || `CMR-${String(id).padStart(6, "0")}`;
			if (!number) await conn.query(`UPDATE ${T.r} SET number = ? WHERE id = ?`, [data.number, id]);
		}
		const rows = c.lines.map((l) => [id, l.id_movement, l.id_order, l.id_product, l.id_variant, l.date, l.qty, l.gross, l.vat]);
		for (let i = 0; i < rows.length; i += 1000) await conn.query(`INSERT INTO ${T.i} (id_report, id_movement, id_order, id_product, id_variant, date_sale, qty, gross, vat) VALUES ?`, [rows.slice(i, i + 1000)]);
		await require("../finance/settlements").syncCommission(conn, { ...data, id, status: "posted" });
		await require("./posting").enqueue(conn, "commission_report", id);
		await conn.commit();
		return { id, number: data.number };
	} catch (e) {
		await conn.rollback().catch(() => {});
		if (e.code === "ER_DUP_ENTRY") throw httpErr(409, "inventory.e.commission_duplicate");
		throw e;
	} finally {
		conn.release();
	}
}
async function remove(req, id) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[cur]] = await conn.query(`SELECT * FROM ${T.r} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!cur) throw httpErr(404, "inventory.e.not_found");
		inv().assertOrg(req, cur.id_organization);
		await require("./periods").assertOpen(req, cur.id_organization, ymd(cur.date_doc));
		await conn.query(`DELETE FROM ${T.i} WHERE id_report = ?`, [cur.id]);
		await conn.query(`DELETE FROM ${T.r} WHERE id = ?`, [cur.id]);
		await require("../finance/settlements").syncCommission(conn, { ...cur, status: "deleted" });
		await require("./posting").enqueue(conn, "commission_report", Number(cur.id));
		await conn.commit();
		return {};
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/** Дані друкованої форми: сторони, рядки за товарами, підсумки */
async function printData(req, id, idLang) {
	const [[r]] = await pool.query(`SELECT r.*, w.name AS warehouse FROM ${T.r} r JOIN ${T.wh} w ON w.id = r.id_warehouse WHERE r.id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "inventory.e.not_found");
	inv().assertOrg(req, r.id_organization);
	const [[org]] = await pool.query(`SELECT name_short, name_full FROM \`${P}organizations\` WHERE id = ?`, [r.id_organization]);
	const [[party]] = r.direction === "issued" ? await pool.query(`SELECT name FROM ${T.s} WHERE id = ?`, [r.id_party]) : await pool.query(`SELECT display_name AS name FROM ${T.c} WHERE id = ?`, [r.id_party]);
	const [lines] = await pool.query(
		`SELECT i.id_product, p.sku, (SELECT d.name FROM ${T.pd} d WHERE d.id_product = i.id_product ORDER BY d.id_lang = ? DESC, d.id_lang LIMIT 1) AS name, SUM(i.qty) AS qty, SUM(i.gross) AS gross, SUM(i.vat) AS vat
		   FROM ${T.i} i LEFT JOIN ${T.p} p ON p.id = i.id_product WHERE i.id_report = ? GROUP BY i.id_product, p.sku ORDER BY name`,
		[Number(idLang) || 1, r.id]
	);
	const x = row(r);
	return {
		...x, currency: r.currency, organization: (org && (org.name_full || org.name_short)) || "", party: (party && party.name) || `#${r.id_party}`, payable: D(r.gross).minus(r.commission).toString(),
		lines: lines.map((l) => ({ sku: l.sku || "", name: l.name || `#${l.id_product}`, qty: String(l.qty), gross: String(l.gross), vat: Number(r.party_vat) ? String(l.vat) : "0" })),
	};
}

require("./posting").registerProvider("commission_report", {
	docTypes: ["commission_issued", "commission_received"],
	async load(id) {
		const [[r]] = await pool.query(`SELECT * FROM ${T.r} WHERE id = ?`, [Number(id)]);
		if (!r) return [];
		const issued = r.direction === "issued";
		// Комісіонер буває і карткою постачальника (його вхідні податкові документи)
		const [[sup]] = issued ? [[null]] : await pool.query(`SELECT id FROM ${T.s} WHERE id_client = ? AND deleted_at IS NULL ORDER BY id LIMIT 1`, [r.id_party]);
		const d = ymd(r.date_doc);
		return [{
			doc_type: `commission_${r.direction}`, ref: String(r.id), id_organization: Number(r.id_organization), date: d, date_doc: d, description: r.number,
			vars: { report: {
				id: Number(r.id), number: r.number, warehouse: Number(r.id_warehouse), supplier: issued ? Number(r.id_party) : sup ? Number(sup.id) : null, client: issued ? null : Number(r.id_party),
				gross: String(r.gross), vat: String(r.vat), net: D(r.gross).minus(r.vat).toString(), commission: String(r.commission), commission_vat: String(r.commission_vat), commission_net: D(r.commission).minus(r.commission_vat).toString(),
			} },
		}];
	},
	async list(from, to, idOrg) {
		const [rows] = await pool.query(`SELECT id FROM ${T.r} WHERE date_doc >= ? AND date_doc <= ?${idOrg ? " AND id_organization = ?" : ""}`, idOrg ? [from, to, idOrg] : [from, to]);
		return rows.map((r) => Number(r.id));
	},
});

module.exports = { unitPrices, linesOf, compute, preview, list, save, remove, printData };
