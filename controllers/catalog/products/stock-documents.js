"use strict";

const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const scope = require("../../authorization/access-scope");
const settings = require("./settings");
const descriptions = require("./descriptions");
const stock = require("./stock");
const { nextSequence } = require("./sku");
const { validateDocument } = require("../../../validator/catalog/products/stock-documents");
const pricing = require("./pricing");
const history = require("./history");
const { pick } = require("../../../helpers/security");
const logging = require("../../../logging/logging");

const P = config.get("configDatabase").prefix;
const PREFIX = { receipt: "RCV", transfer: "TRF", writeoff: "WOF", inventory: "INV", return: "RET", adjustment: "ADJ", supplier_return: "RTS", assembly: "ASM", disassembly: "DSM", revaluation: "RVL", issue: "ISS", processing: "PRC" };
// Вибуття зі складу: списання, повернення постачальнику, видача у використання (витрати, МШП в експлуатації)
const OUT_TYPES = { writeoff: "written_off", supplier_return: "returned", issue: "written_off" };
// Комплектація / розкомплектація (D9): рядки — комплекти (товари типу bundle), склад — їхні обов'язкові компоненти
const KIT_TYPES = ["assembly", "disassembly"];
const REF = "stock_document";
const { D } = require("../../../helpers/money");
const approvals = () => require("../../approvals/approvals");

function httpErr(status, message, errors, extra) {
	return Object.assign(new Error(message), { status, errors }, extra || {});
}

async function tx(fn) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const r = await fn(conn);
		await conn.commit();
		return r;
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

const likeOf = (s) => "%" + String(s).replace(/[\\%_]/g, "\\$&") + "%";

// ═══ СПИСОК ════════════════════════════════════════════
/** Склади документа: досить доступу до одного (відправник або отримувач переміщення) */
const whOf = (d) => [d.id_warehouse, d.id_warehouse_to].filter(Boolean);
/**
 * Доступ до документа за складами користувача. Проводить, змінює і скасовує той, хто має склад документа;
 * отримує переміщення (side = "to") — той, хто має склад призначення.
 */
async function assertAccess(req, id, side) {
	if (!scope.allowed(req, "warehouses")) return;
	const [[d]] = await pool.query(`SELECT id_warehouse, id_warehouse_to FROM ${P}products_stock_documents WHERE id = ?`, [id]);
	if (!d) throw httpErr(404, "Not found");
	scope.assert(req, "warehouses", ...(side === "any" ? whOf(d) : [side === "to" ? d.id_warehouse_to : d.id_warehouse]));
}

async function list(q, req) {
	const size = Math.min(Math.max(parseInt(q.size, 10) || 50, 1), 200);
	const page = Math.max(parseInt(q.page, 10) || 1, 1);
	const wc = scope.clause(req, "warehouses", "d.id_warehouse", "d.id_warehouse_to");
	const where = [`1 = 1${wc.sql}`];
	const params = [...wc.params];
	if (pick(PREFIX, q.type)) {
		where.push("d.type = ?");
		params.push(q.type);
	}
	if (["draft", "in_transit", "posted", "cancelled"].includes(q.status)) {
		where.push("d.status = ?");
		params.push(q.status);
	}
	if (parseInt(q.id_warehouse, 10) > 0) {
		where.push("(d.id_warehouse = ? OR d.id_warehouse_to = ? OR d.id_warehouse_transit = ?)");
		params.push(parseInt(q.id_warehouse, 10), parseInt(q.id_warehouse, 10), parseInt(q.id_warehouse, 10));
	}
	if (/^\d{4}-\d{2}-\d{2}$/.test(q.date_from || "")) {
		where.push("d.date_document >= ?");
		params.push(q.date_from);
	}
	if (/^\d{4}-\d{2}-\d{2}$/.test(q.date_to || "")) {
		where.push("d.date_document <= ?");
		params.push(q.date_to);
	}
	if (String(q.search || "").trim()) {
		where.push("(d.number LIKE ? OR d.external_number LIKE ? OR d.comment LIKE ?)");
		const like = likeOf(String(q.search).trim());
		params.push(like, like, like);
	}
	const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM ${P}products_stock_documents d WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(
		`SELECT d.id, d.number, d.type, d.status, d.date_document, d.date_posted, d.external_number,
		        w.code AS warehouse, wt.code AS warehouse_to, wx.code AS warehouse_transit, s.name AS supplier,
		        (SELECT COUNT(*) FROM ${P}products_stock_documents_items i WHERE i.id_document = d.id) AS lines_count,
		        (SELECT COALESCE(SUM(ABS(i.qty)), 0) FROM ${P}products_stock_documents_items i WHERE i.id_document = d.id) AS qty_total,
		        NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS author
		   FROM ${P}products_stock_documents d
		   JOIN ${P}products_warehouses w ON w.id = d.id_warehouse
		   LEFT JOIN ${P}products_warehouses wt ON wt.id = d.id_warehouse_to
		   LEFT JOIN ${P}products_warehouses wx ON wx.id = d.id_warehouse_transit
		   LEFT JOIN ${P}products_suppliers s ON s.id = d.id_supplier
		   LEFT JOIN ${P}users u ON u.id = d.id_user_add
		  WHERE ${where.join(" AND ")}
		  ORDER BY d.date_document DESC, d.id DESC
		  LIMIT ? OFFSET ?`,
		[...params, size, (page - 1) * size]
	);
	return { last_page: Math.max(Math.ceil(total / size), 1), last_row: total, data: rows };
}

// ═══ ЧИТАННЯ ═══════════════════════════════════════════
async function get(id, idLang, perms) {
	const [[doc]] = await pool.query(
		`SELECT d.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS author,
		        NULLIF(TRIM(CONCAT_WS(' ', up.first_name, up.last_name)), '') AS posted_by,
		        NULLIF(TRIM(CONCAT_WS(' ', ur.first_name, ur.last_name)), '') AS received_by,
		        COALESCE((SELECT w.id_organization FROM ${P}products_warehouses w WHERE w.id = d.id_warehouse), (SELECT o.id FROM ${P}organizations o WHERE o.is_default = 1 LIMIT 1)) AS id_organization
		   FROM ${P}products_stock_documents d
		   LEFT JOIN ${P}users u ON u.id = d.id_user_add
		   LEFT JOIN ${P}users up ON up.id = d.id_user_posted
		   LEFT JOIN ${P}users ur ON ur.id = d.id_user_received
		  WHERE d.id = ?`,
		[id]
	);
	if (!doc) throw httpErr(404, "Not found");
	const langs = await descriptions.contentLanguages();
	const primary = langs[0] ? langs[0].id : idLang;
	const [items] = await pool.query(
		`SELECT i.id_product, i.id_variant, i.id_location, i.batch_no, i.expiry_date, i.qty, i.qty_expected, i.role, i.share, ${perms.cost ? `i.cost_price, i.cost_before, (SELECT v.value_after / NULLIF(v.qty_after, 0) FROM ${P}inventory_valuation v WHERE v.id_product = i.id_product AND v.id_variant = i.id_variant AND v.id_warehouse = ${Number(doc.id_warehouse)} ORDER BY v.id_movement DESC LIMIT 1) AS current_unit,` : ""} i.serials,
		        p.sku, p.type AS product_type, v.sku AS variant_sku,
		        COALESCE(NULLIF(pd.name, ''), pdp.name, CONCAT('#', p.id)) AS name,
		        (SELECT GROUP_CONCAT(COALESCE(NULLIF(vd.name, ''), vdp.name, av.code) ORDER BY ax.sort_order SEPARATOR ' / ')
		           FROM ${P}products_variant_values vv
		           JOIN ${P}products_attribute_values av ON av.id = vv.id_attribute_value
		           LEFT JOIN ${P}products_variant_axes ax ON ax.id_product = v.id_product AND ax.id_attribute = vv.id_attribute
		           LEFT JOIN ${P}products_attribute_values_description vd  ON vd.id_attribute_value = vv.id_attribute_value AND vd.id_lang = ?
		           LEFT JOIN ${P}products_attribute_values_description vdp ON vdp.id_attribute_value = vv.id_attribute_value AND vdp.id_lang = ?
		          WHERE vv.id_variant = v.id) AS variant_label,
		        (SELECT s.on_hand FROM ${P}products_stock s WHERE s.id_product = i.id_product AND s.id_variant = i.id_variant AND s.id_warehouse = ?) AS current_on_hand
		   FROM ${P}products_stock_documents_items i
		   JOIN ${P}products p ON p.id = i.id_product
		   LEFT JOIN ${P}products_variants v ON v.id = i.id_variant
		   LEFT JOIN ${P}products_description pd  ON pd.id_product = p.id AND pd.id_lang = ?
		   LEFT JOIN ${P}products_description pdp ON pdp.id_product = p.id AND pdp.id_lang = ?
		  WHERE i.id_document = ?
		  ORDER BY i.id`,
		[idLang, primary, doc.id_warehouse, idLang, primary, id]
	);
	return {
		...doc,
		items: items.map((it) => ({ ...it, serials: typeof it.serials === "string" ? JSON.parse(it.serials) : it.serials || [] })),
	};
}

// ═══ ЧЕРНЕТКА ══════════════════════════════════════════
async function assertRefs(conn, h, list) {
	const [whs] = await conn.query(`SELECT id, status, type, id_supplier FROM ${P}products_warehouses WHERE id IN (?) AND deleted_at IS NULL`, [[h.id_warehouse, h.id_warehouse_to, h.id_warehouse_transit].filter(Boolean)]);
	const active = new Set(whs.filter((w) => Number(w.status) === 1).map((w) => w.id));
	// Переміщення через транзит (D8): проміжний склад — активний склад типу "transit", відмінний від обох
	if (h.id_warehouse_transit) {
		const tw = whs.find((w) => w.id === h.id_warehouse_transit);
		if (!tw || !active.has(tw.id) || tw.type !== "transit" || [h.id_warehouse, h.id_warehouse_to].includes(tw.id))
			throw httpErr(400, "Validation failed", [{ field: "header.id_warehouse_transit", message: "transit warehouse not found, inactive or not of type transit" }]);
	}
	if (!active.has(h.id_warehouse)) throw httpErr(400, "Validation failed", [{ field: "header.id_warehouse", message: "warehouse not found or inactive" }]);
	if (h.id_warehouse_to && !active.has(h.id_warehouse_to)) throw httpErr(400, "Validation failed", [{ field: "header.id_warehouse_to", message: "warehouse not found or inactive" }]);
	if (h.id_supplier) {
		const [[s]] = await conn.query(`SELECT id FROM ${P}products_suppliers WHERE id = ? AND deleted_at IS NULL`, [h.id_supplier]);
		if (!s) throw httpErr(400, "Validation failed", [{ field: "header.id_supplier", message: "supplier not found" }]);
	}
	// Чужі товари не змішуються зі своїми: переміщення і переробка — лише в межах одного власника
	const { isForeign } = require("../../accounting/item-groups");
	const src = whs.find((w) => w.id === h.id_warehouse);
	const dst = whs.find((w) => w.id === h.id_warehouse_to);
	if (dst && (isForeign(src.type) || isForeign(dst.type)) && (src.type !== dst.type || Number(src.id_supplier || 0) !== Number(dst.id_supplier || 0)))
		throw httpErr(409, "catalog.stock.e.owner_mix", [{ field: "header.id_warehouse_to", message: "different owner" }]);
	if (isForeign(src.type) && ["assembly", "disassembly", "revaluation", "issue"].includes(h.type)) throw httpErr(409, "catalog.stock.e.owner_type", [{ field: "header.id_warehouse", message: "goods of another owner" }]);
	if (isForeign(src.type) && Number(h.fee_amount) > 0) throw httpErr(400, "catalog.stock.e.owner_fee", [{ field: "header.fee_amount", message: "goods of another owner" }]);
	if (h.type === "issue") {
		for (const [col, table] of [["id_department", "company_departments"], ["id_employee", "users"]]) {
			if (!h[col]) continue;
			const [[x]] = await conn.query(`SELECT id FROM ${P}${table} WHERE id = ?`, [h[col]]);
			if (!x) throw httpErr(400, "Validation failed", [{ field: `header.${col}`, message: "not found" }]);
		}
	}
	if (!list.length) return;

	const ids = [...new Set(list.map((i) => i.id_product))];
	const [products] = await conn.query(`SELECT id, type, track_inventory, deleted_at FROM ${P}products WHERE id IN (?)`, [ids]);
	if (KIT_TYPES.includes(h.type)) {
		const [kits] = await conn.query(`SELECT id_bundle, COUNT(*) AS n FROM ${P}products_bundle_items WHERE id_bundle IN (?) AND is_optional = 0 GROUP BY id_bundle`, [ids]);
		const withItems = new Set(kits.map((k) => Number(k.id_bundle)));
		list.forEach((it, i) => {
			const p = products.find((x) => x.id === it.id_product);
			if (p && (p.type !== "bundle" || !withItems.has(Number(p.id)))) throw httpErr(400, "Validation failed", [{ field: `items.${i}`, message: "not a bundle with components" }]);
		});
	}
	const byId = new Map(products.map((p) => [p.id, p]));
	const variantIds = [...new Set(list.map((i) => i.id_variant).filter(Boolean))];
	const variantOwner = new Map();
	if (variantIds.length) {
		const [vs] = await conn.query(`SELECT id, id_product FROM ${P}products_variants WHERE id IN (?)`, [variantIds]);
		vs.forEach((v) => variantOwner.set(v.id, v.id_product));
	}
	const targetWh = h.id_warehouse_to || h.id_warehouse;
	const locIds = [...new Set(list.map((i) => i.id_location).filter(Boolean))];
	const validLocs = new Set();
	if (locIds.length) {
		const [ls] = await conn.query(`SELECT id FROM ${P}products_warehouse_locations WHERE id IN (?) AND id_warehouse = ?`, [locIds, targetWh]);
		ls.forEach((l) => validLocs.add(l.id));
	}

	list.forEach((it, i) => {
		const f = `items.${i}`;
		const p = byId.get(it.id_product);
		if (!p || p.deleted_at) throw httpErr(400, "Validation failed", [{ field: f, message: "product not found" }]);
		if (!Number(p.track_inventory)) throw httpErr(400, "Validation failed", [{ field: f, message: "product does not track inventory" }]);
		if (["service", "digital", "gift_card"].includes(p.type)) throw httpErr(400, "Validation failed", [{ field: f, message: "product has no physical stock" }]);
		if (p.type === "variable" && !it.id_variant) throw httpErr(400, "Validation failed", [{ field: f, message: "select a variant" }]);
		if (it.id_variant && variantOwner.get(it.id_variant) !== it.id_product) throw httpErr(400, "Validation failed", [{ field: f, message: "variant does not belong to product" }]);
		if (it.id_location && !validLocs.has(it.id_location)) throw httpErr(400, "Validation failed", [{ field: `${f}.id_location`, message: "location does not belong to warehouse" }]);
	});
}

async function saveDraft(id, body, ctx) {
	const v = validateDocument(body);
	if (!v.valid) throw httpErr(400, "Validation failed", v.errors);
	const h = v.header;
	if (id) await approvals().assertEditable("stock_document", id);

	return tx(async (conn) => {
		await assertRefs(conn, h, v.items);
		let oldCost = new Map();

		if (id) {
			const [[cur]] = await conn.query(`SELECT * FROM ${P}products_stock_documents WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "Not found");
			if (cur.status !== "draft") throw httpErr(409, "Only draft documents can be edited");
			if (Number(body.version) !== Number(cur.version)) throw httpErr(409, "Document was changed by someone else", null, { code: "version_conflict", version: cur.version });
			if (cur.type !== h.type) throw httpErr(400, "Validation failed", [{ field: "header.type", message: "type cannot be changed" }]);
			if (!ctx.perms.cost) {
				const [old] = await conn.query(`SELECT id_product, id_variant, batch_no, cost_price FROM ${P}products_stock_documents_items WHERE id_document = ?`, [id]);
				oldCost = new Map(old.map((o) => [`${o.id_product}:${o.id_variant}:${o.batch_no || ""}`, o.cost_price]));
			}
			await conn.query(
				`UPDATE ${P}products_stock_documents
				    SET id_warehouse = ?, id_warehouse_to = ?, id_warehouse_transit = ?, id_supplier = ?, external_number = ?, currency = ?, comment = ?, date_document = ?, id_department = ?, id_employee = ?, purpose = ?, fee_amount = ?, version = version + 1
				  WHERE id = ?`,
				[h.id_warehouse, h.id_warehouse_to, h.id_warehouse_transit, h.id_supplier, h.external_number, h.currency, h.comment, h.date_document, h.id_department, h.id_employee, h.purpose, h.fee_amount, id]
			);
			await conn.query(`DELETE FROM ${P}products_stock_documents_items WHERE id_document = ?`, [id]);
		} else {
			const seq = await nextSequence("stock_" + h.type, conn);
			const number = `${PREFIX[h.type]}-${h.date_document.slice(0, 4)}-${String(seq).padStart(6, "0")}`;
			const [r] = await conn.query(
				`INSERT INTO ${P}products_stock_documents (number, type, status, id_warehouse, id_warehouse_to, id_warehouse_transit, id_supplier, external_number, currency, comment, id_user_add, date_document, id_department, id_employee, purpose, fee_amount)
				 VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[number, h.type, h.id_warehouse, h.id_warehouse_to, h.id_warehouse_transit, h.id_supplier, h.external_number, h.currency, h.comment, ctx.idUser, h.date_document, h.id_department, h.id_employee, h.purpose, h.fee_amount]
			);
			id = r.insertId;
		}

		if (v.items.length) {
			await conn.query(
				`INSERT INTO ${P}products_stock_documents_items (id_document, id_product, id_variant, id_location, batch_no, expiry_date, qty, cost_price, serials, role, share) VALUES ?`,
				[
					v.items.map((it) => {
						const cost = ctx.perms.cost ? it.cost_price : oldCost.get(`${it.id_product}:${it.id_variant}:${it.batch_no || ""}`) ?? null;
						return [id, it.id_product, it.id_variant, it.id_location, it.batch_no, it.expiry_date, it.qty, cost, it.serials.length ? JSON.stringify(it.serials) : null, it.role, it.share];
					}),
				]
			);
		}
		const [[{ version }]] = await conn.query(`SELECT version FROM ${P}products_stock_documents WHERE id = ?`, [id]);
		return { id, version };
	});
}

async function removeDraft(id) {
	await approvals().assertEditable("stock_document", id);
	return tx(async (conn) => {
		const [[cur]] = await conn.query(`SELECT status FROM ${P}products_stock_documents WHERE id = ? FOR UPDATE`, [id]);
		if (!cur) throw httpErr(404, "Not found");
		if (cur.status !== "draft") throw httpErr(409, "Only draft documents can be deleted — cancel posted documents instead");
		await conn.query(`DELETE FROM ${P}products_stock_documents WHERE id = ?`, [id]);
		return { ok: true };
	});
}

// ═══ ПАРТІЇ ТА СЕРІЙНИКИ ═══════════════════════════════
async function batchIn(conn, it, idWarehouse, qty) {
	await conn.query(
		`INSERT INTO ${P}products_stock_batches (id_product, id_variant, id_warehouse, batch_no, expiry_date, qty, cost_price)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON DUPLICATE KEY UPDATE qty = qty + VALUES(qty), expiry_date = COALESCE(VALUES(expiry_date), expiry_date), cost_price = COALESCE(VALUES(cost_price), cost_price)`,
		[it.id_product, it.id_variant, idWarehouse, it.batch_no, it.expiry_date, qty, it.cost_price]
	);
	const [[b]] = await conn.query(`SELECT id FROM ${P}products_stock_batches WHERE id_product = ? AND id_variant = ? AND id_warehouse = ? AND batch_no = ?`, [it.id_product, it.id_variant, idWarehouse, it.batch_no]);
	return b.id;
}

async function batchOut(conn, it, idWarehouse, qty, field) {
	const [[b]] = await conn.query(
		`SELECT id, qty FROM ${P}products_stock_batches WHERE id_product = ? AND id_variant = ? AND id_warehouse = ? AND batch_no = ? FOR UPDATE`,
		[it.id_product, it.id_variant, idWarehouse, it.batch_no]
	);
	if (!b || Number(b.qty) + 1e-9 < qty) throw httpErr(409, "Insufficient batch quantity", [{ field, message: `batch ${it.batch_no}: not enough quantity` }]);
	await conn.query(`UPDATE ${P}products_stock_batches SET qty = qty - ? WHERE id = ?`, [qty, b.id]);
	return b.id;
}

async function serialsIn(conn, it, idWarehouse, idBatch, field) {
	for (const s of it.serials) {
		try {
			await conn.query(
				`INSERT INTO ${P}products_stock_serials (id_product, id_variant, id_warehouse, id_batch, serial, status) VALUES (?, ?, ?, ?, ?, 'in_stock')`,
				[it.id_product, it.id_variant, idWarehouse, idBatch, s]
			);
		} catch (e) {
			if (e.code === "ER_DUP_ENTRY") throw httpErr(409, "Serial number already exists", [{ field, message: `serial ${s} already registered` }]);
			throw e;
		}
	}
}

async function serialsMove(conn, it, fromWh, toWh, newStatus, field) {
	const [rows] = await conn.query(
		`SELECT id, serial FROM ${P}products_stock_serials WHERE id_product = ? AND serial IN (?) AND id_warehouse = ? AND status = 'in_stock' FOR UPDATE`,
		[it.id_product, it.serials, fromWh]
	);
	if (rows.length !== it.serials.length) {
		const ok = new Set(rows.map((r) => r.serial));
		throw httpErr(409, "Serial numbers not available", [{ field, message: `not in stock: ${it.serials.filter((s) => !ok.has(s)).join(", ")}` }]);
	}
	await conn.query(`UPDATE ${P}products_stock_serials SET id_warehouse = ?, status = ? WHERE id IN (?)`, [toWh, newStatus, rows.map((r) => r.id)]);
}

// ═══ ПРОВЕДЕННЯ ════════════════════════════════════════
/**
 * Собівартість із надходження (налаштування "Склад → Собівартість"): last — ціна останнього надходження,
 * average — середньозважена (залишок за старою собівартістю + надходження за новою). Рахуємо в базовій валюті
 * (курс валюти документа); якщо собівартість товару ведеться у валюті документа — середня рахується в ній же.
 * Повертає [{ id, changes }] для історії та id товарів для перерахунку "ціни за формулою".
 */
async function applyReceiptCost(conn, doc, items, method, cx) {
	const groups = new Map();
	for (const it of items) {
		if (!(Number(it.cost_price) > 0) || !(it.qty > 0)) continue;
		const k = `${it.id_product}:${it.id_variant}`;
		const g = groups.get(k) || { id_product: it.id_product, id_variant: it.id_variant, qty: 0, sum: 0 };
		g.qty += it.qty;
		g.sum += it.qty * Number(it.cost_price);
		groups.set(k, g);
	}
	const hist = new Map();
	const touched = new Set();
	const docCur = doc.currency && doc.currency !== cx.base ? doc.currency : null;
	for (const g of groups.values()) {
		const unitDoc = g.sum / g.qty; // у валюті документа
		const isVar = Number(g.id_variant) > 0;
		const [[t]] = isVar
			? await conn.query(`SELECT id, cost_price, cost_currency, cost_cur FROM ${P}products_variants WHERE id = ? AND id_product = ? FOR UPDATE`, [g.id_variant, g.id_product])
			: await conn.query(`SELECT id, cost_price, cost_currency, cost_cur FROM ${P}products WHERE id = ? FOR UPDATE`, [g.id_product]);
		if (!t) continue;
		const [[s]] = await conn.query(`SELECT COALESCE(SUM(on_hand), 0) AS q FROM ${P}products_stock WHERE id_product = ? AND id_variant = ?`, [g.id_product, g.id_variant]);
		const oldQty = Math.max(0, Number(s.q) - g.qty); // залишок до надходження (документ уже проведено)
		const own = t.cost_currency || null;
		// Та сама валюта, що й у собівартості товару — середня у валюті; інакше — у базовій
		const inCur = own && own === docCur;
		const oldVal = inCur ? (t.cost_cur === null ? null : Number(t.cost_cur)) : t.cost_price === null ? null : Number(t.cost_price);
		const newUnit = inCur ? unitDoc : cx.plain(unitDoc, docCur);
		const val = method === "average" && oldVal !== null && oldQty > 0 ? (oldVal * oldQty + newUnit * g.qty) / (oldQty + g.qty) : newUnit;
		const set = {};
		if (inCur) {
			set.cost_cur = Math.round(val * 10000) / 10000;
			set.cost_price = cx.plain(set.cost_cur, own);
		} else if (own && cx.rate(own)) {
			// Собівартість у іншій валюті — зберігаємо в ній (перерахунок через базову)
			set.cost_price = Math.round(val * 10000) / 10000;
			set.cost_cur = Math.round((set.cost_price / cx.rate(own)) * 10000) / 10000;
		} else {
			set.cost_price = Math.round(val * 10000) / 10000;
			set.cost_cur = null;
		}
		if (t.cost_price !== null && Math.abs(Number(t.cost_price) - set.cost_price) < 0.00005) continue;
		const keys = Object.keys(set);
		await conn.query(`UPDATE ${P}${isVar ? "products_variants" : "products"} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => set[k]), t.id]);
		if (!isVar) await conn.query(`UPDATE ${P}products SET version = version + 1, date_edit = NOW() WHERE id = ?`, [g.id_product]);
		else await conn.query(`UPDATE ${P}products SET version = version + 1, date_edit = NOW() WHERE id = ?`, [g.id_product]);
		const list = hist.get(g.id_product) || hist.set(g.id_product, []).get(g.id_product);
		list.push({ field: isVar ? `variant.${g.id_variant}.cost_price` : "cost_price", old: t.cost_price === null ? null : Number(t.cost_price), new: set.cost_price });
		touched.add(g.id_product);
	}
	return { hist, touched };
}

/** Організація складу; склад без організації — основної */
async function orgOfWarehouse(conn, wh) {
	if (wh && wh.id_organization) return Number(wh.id_organization);
	const [[def]] = await conn.query(`SELECT id FROM ${P}organizations WHERE is_default = 1 LIMIT 1`);
	return def ? Number(def.id) : 0;
}
async function post(id, body, ctx) {
	// Є маршрут погодження — проводиться лише погоджений документ (controllers/approvals)
	await approvals().guard("stock_document", id);
	const cfg = await settings.get("stock");
	const cx = await pricing.currencyCtx();
	let costResult = null;
	let docNumber = null;
	const res = await tx(async (conn) => {
		const [[doc]] = await conn.query(`SELECT * FROM ${P}products_stock_documents WHERE id = ? FOR UPDATE`, [id]);
		if (!doc) throw httpErr(404, "Not found");
		if (doc.status !== "draft") throw httpErr(409, "Document is already posted or cancelled");
		if (Number(body.version) !== Number(doc.version)) throw httpErr(409, "Document was changed by someone else", null, { code: "version_conflict", version: doc.version });

		const [rawItems] = await conn.query(`SELECT * FROM ${P}products_stock_documents_items WHERE id_document = ?`, [id]);
		if (!rawItems.length) throw httpErr(400, "Document has no lines");
		const items = rawItems
			.map((it) => ({ ...it, qty: Number(it.qty), serials: typeof it.serials === "string" ? JSON.parse(it.serials) : it.serials || [] }))
			// Стабільний порядок блокування рядків залишку — захист від deadlock між паралельними проведеннями
			.sort((a, b) => a.id_product - b.id_product || a.id_variant - b.id_variant || a.id - b.id);

		const [[wh]] = await conn.query(`SELECT type, id_organization FROM ${P}products_warehouses WHERE id = ?`, [doc.id_warehouse]);
		const whType = wh ? wh.type : "own";
		await assertRefs(conn, { type: doc.type, id_warehouse: doc.id_warehouse, id_warehouse_to: doc.id_warehouse_to, id_warehouse_transit: doc.id_warehouse_transit, id_supplier: doc.id_supplier, fee_amount: doc.fee_amount }, items);
		// Переміщення через транзит: спершу на склад у дорозі, отримання — окремою дією (receive)
		const toWh = doc.type === "transfer" && doc.id_warehouse_transit ? doc.id_warehouse_transit : doc.id_warehouse_to;

		const base = { refType: REF, refId: id, idUser: ctx.idUser, comment: doc.number };
		// Надходження до дати початку обліку — початковий залишок: рух датою документа (controllers/accounting/opening.js)
		if (doc.type === "receipt") base.dateMove = await require("../../accounting/opening").stockDate(await orgOfWarehouse(conn, wh), doc.date_document);
		const counted = doc.type === "inventory" ? countedTotals(items) : null;
		for (const [i, it] of items.entries()) {
			const f = `items.${i}`;
			const useBatch = cfg.track_batches && it.batch_no;
			const useSerials = cfg.track_serials && it.serials.length;
			const common = { ...base, idProduct: it.id_product, idVariant: it.id_variant };

			if (doc.type === "receipt" || doc.type === "return") {
				const idBatch = useBatch ? await batchIn(conn, it, doc.id_warehouse, it.qty) : null;
				if (useSerials) await serialsIn(conn, it, doc.id_warehouse, idBatch, f);
				// Собівартість у русі — у базовій валюті (курс валюти документа)
				const costBase = it.cost_price === null || it.cost_price === undefined ? null : cx.plain(Number(it.cost_price), doc.currency && doc.currency !== cx.base && cx.has(doc.currency) ? doc.currency : null);
				await stock.adjust(conn, { ...common, idWarehouse: doc.id_warehouse, delta: it.qty, type: doc.type, costPrice: costBase, idBatch });
			} else if (pick(OUT_TYPES, doc.type)) {
				// Повернення постачальнику — вибуття, як списання; ціна рядка — сума повернення постачальнику (не собівартість)
				const idBatch = useBatch ? await batchOut(conn, it, doc.id_warehouse, it.qty, f) : null;
				if (useSerials) await serialsMove(conn, it, doc.id_warehouse, doc.id_warehouse, OUT_TYPES[doc.type], f);
				await stock.adjust(conn, { ...common, idWarehouse: doc.id_warehouse, delta: -it.qty, type: doc.type, idBatch });
			} else if (doc.type === "transfer") {
				if (useBatch) {
					await batchOut(conn, it, doc.id_warehouse, it.qty, f);
					await batchIn(conn, it, toWh, it.qty);
				}
				if (useSerials) await serialsMove(conn, it, doc.id_warehouse, toWh, "in_stock", f);
				await stock.adjust(conn, { ...common, idWarehouse: doc.id_warehouse, delta: -it.qty, type: "transfer_out" });
				await stock.adjust(conn, { ...common, idWarehouse: toWh, delta: it.qty, type: "transfer_in" });
			} else if (KIT_TYPES.includes(doc.type)) {
				await kitMove(conn, doc, it, common, cx);
			} else if (doc.type === "processing") {
				// Матеріали — зі складу переробника, продукція — на склад-отримувач; її вартість рахує оцінка запасів
				const out = it.role === "out";
				await stock.adjust(conn, { ...common, idWarehouse: out ? doc.id_warehouse_to : doc.id_warehouse, delta: out ? it.qty : -it.qty, type: out ? "processing_in" : "processing_out" });
			} else if (doc.type === "revaluation") {
				await revalue(conn, doc, it, common, f);
			} else if (doc.type === "adjustment") {
				await stock.adjust(conn, { ...common, idWarehouse: doc.id_warehouse, delta: it.qty, type: "adjustment" });
			} else if (doc.type === "inventory") {
				await countLine(conn, doc, it, common, counted.get(`${it.id_product}:${it.id_variant}`));
			}

			// Комірка зберігається на рядку залишку складу-отримувача (переміщення через транзит — при отриманні)
			if (it.id_location && !(doc.type === "transfer" && doc.id_warehouse_transit)) {
				await conn.query(
					`UPDATE ${P}products_stock SET id_location = ? WHERE id_product = ? AND id_variant = ? AND id_warehouse = ?`,
					[it.id_location, it.id_product, it.id_variant, doc.id_warehouse_to || doc.id_warehouse]
				);
			}
		}

		// Надходження → собівартість товарів (якщо не "вручну")
		if (doc.type === "receipt" && !require("../../accounting/item-groups").isForeign(whType) && cfg.cost_method && cfg.cost_method !== "manual") costResult = await applyReceiptCost(conn, { ...doc, currency: doc.currency && cx.has(doc.currency) ? doc.currency : null }, items, cfg.cost_method, cx);
		docNumber = doc.number;
		// Малоцінні предмети — у реєстр виданих (controllers/accounting/in-use.js)
		if (doc.type === "issue") await require("../../accounting/in-use").issued(conn, doc, items);

		const st = doc.type === "transfer" && doc.id_warehouse_transit ? "in_transit" : "posted";
		await conn.query(`UPDATE ${P}products_stock_documents SET status = ?, date_posted = NOW(), id_user_posted = ?, version = version + 1 WHERE id = ?`, [st, ctx.idUser, id]);
		return { ok: true };
	});
	if (costResult) {
		// Пакет історії документа: собівартість і ціни "за формулою" відкочуються разом зі скасуванням документа
		const batch = history.lazyBatch({ source: "receipt", user: ctx.idUser, title: docNumber, meta: { document: docNumber, id_document: Number(id) } });
		for (const [pid, changes] of costResult.hist) await history.record("products", pid, { user: ctx.idUser, source: "receipt", action: "update", changes, meta: { document: docNumber }, batch: await batch() });
		// Нова собівартість → нова ціна для товарів "за формулою"
		const [auto] = costResult.touched.size ? await pool.query(`SELECT id FROM ${P}products WHERE id IN (?) AND price_auto = 1 AND deleted_at IS NULL`, [[...costResult.touched]]) : [[]];
		if (auto.length) await pricing.recalcFormula({ ids: auto.map((r) => r.id), apply: true, idUser: ctx.idUser, source: "receipt", batch }).catch((e) => logging.error("[receipt formula]", e.message));
		res.cost_updated = costResult.touched.size;
	}
	// Надходження від постачальника → наш борг постачальнику; повернення постачальнику — зменшує борг (взаєморозрахунки, F5)
	await require("../../finance/settlements").syncStockDocNow(Number(id));
	return res;
}

// ═══ ІНВЕНТАРИЗАЦІЯ ════════════════════════════════════
/** Рядки одного товару (різні комірки чи партії) — один підрахунок: Map "товар:варіант" → { first — перший рядок, qty — разом } */
function countedTotals(items) {
	const out = new Map();
	for (const it of items) {
		const k = `${it.id_product}:${it.id_variant}`;
		const t = out.get(k) || { first: it.id, qty: 0 };
		t.qty = Math.round((t.qty + Number(it.qty)) * 1000) / 1000;
		out.set(k, t);
	}
	return out;
}

/** Залишок товару встановлюється один раз — сумою рядків. Розбіжність показує перший рядок, решта — без різниці */
async function countLine(conn, doc, it, common, total) {
	const expected = (v) => conn.query(`UPDATE ${P}products_stock_documents_items SET qty_expected = ? WHERE id = ?`, [v, it.id]);
	if (total.first !== it.id) return expected(it.qty);
	const [[cur]] = await conn.query(`SELECT on_hand FROM ${P}products_stock WHERE id_product = ? AND id_variant = ? AND id_warehouse = ? FOR UPDATE`, [it.id_product, it.id_variant, doc.id_warehouse]);
	await expected(Math.round(((cur ? Number(cur.on_hand) : 0) - (total.qty - it.qty)) * 1000) / 1000);
	await stock.setQty(conn, { ...common, idWarehouse: doc.id_warehouse, qty: total.qty, type: "inventory" });
}

// ═══ КОМПЛЕКТАЦІЯ (D9) ═════════════════════════════════
/**
 * Рядок документа комплектації: комплект qty шт. Компоненти — обов'язкові позиції комплекту з обліком залишків.
 * assembly: компоненти −qty × к-сть, комплект +qty за собівартістю компонентів (з картки товару, у базовій валюті);
 * disassembly — навпаки. Рухи типу bundle_assembly / bundle_disassembly; скасування сторнує їх як звичайно.
 */
/**
 * Переоцінка залишку складу: нова ціна одиниці (базова валюта). Кількість не змінюється — рух з нульовою кількістю,
 * вартість перераховує controllers/accounting/inventory.js. Підвищити ціну можна лише в межах попередніх уцінок цього товару
 * на складі: запаси обліковуються за меншою з двох оцінок — собівартістю або чистою вартістю реалізації.
 */
async function revalue(conn, doc, it, common, f) {
	const where = "id_product = ? AND id_variant = ? AND id_warehouse = ?";
	const key = [it.id_product, it.id_variant, doc.id_warehouse];
	const [[st]] = await conn.query(`SELECT on_hand FROM ${P}products_stock WHERE ${where} FOR UPDATE`, key);
	if (!st || D(st.on_hand).sign() <= 0) throw httpErr(409, "catalog.stock.e.reval_empty", [{ field: f, message: "no stock" }]);
	const [[wait]] = await conn.query(`SELECT 1 AS x FROM ${P}inventory_dirty WHERE id_product = ? AND id_variant = ?`, [it.id_product, it.id_variant]);
	const [[last]] = await conn.query(`SELECT qty_after, value_after FROM ${P}inventory_valuation WHERE ${where} ORDER BY id_movement DESC LIMIT 1`, key);
	// Оцінка ще перераховується (рухи останньої хвилини) або її немає
	if (wait || !last || D(last.qty_after).sign() <= 0) throw httpErr(409, "catalog.stock.e.reval_pending", [{ field: f, message: "valuation is being recalculated" }]);
	const before = D(last.value_after).div(last.qty_after, 6);
	const next = D(it.cost_price);
	if (next.round(4).eq(before.round(4))) throw httpErr(400, "catalog.stock.e.reval_same", [{ field: f, message: "same price" }]);
	if (next.gt(before)) {
		const [prev] = await conn.query(`SELECT amount, qty_after FROM ${P}inventory_valuation WHERE ${where} AND type = 'revaluation'`, key);
		const marked = prev.reduce((a, r) => (D(r.qty_after).sign() > 0 ? a.minus(D(r.amount).div(r.qty_after, 6)) : a), D(0));
		if (next.minus(before).gt(marked.plus("0.0001"))) throw httpErr(409, "catalog.stock.e.reval_limit", [{ field: f, message: "above the original cost" }]);
	}
	await conn.query(`UPDATE ${P}products_stock_documents_items SET qty = ?, cost_before = ? WHERE id = ?`, [st.on_hand, before.round(4).toString(), it.id]);
	await conn.query(
		`INSERT INTO ${P}products_stock_movements (id_product, id_variant, id_warehouse, type, qty, field, qty_before, qty_after, cost_price, ref_type, ref_id, id_user, comment) VALUES (?, ?, ?, 'revaluation', 0, 'on_hand', ?, ?, ?, ?, ?, ?, ?)`,
		[...key, st.on_hand, st.on_hand, next.toString(), REF, doc.id, common.idUser || null, doc.number]
	);
	await require("../../accounting/inventory").markDirty(conn, it.id_product, it.id_variant);
}

async function kitMove(conn, doc, it, common, cx) {
	const [comps] = await conn.query(
		`SELECT b.id_product, b.id_variant, b.qty, p.type, p.track_inventory, COALESCE(v.cost_price, p.cost_price) AS cost
		   FROM ${P}products_bundle_items b JOIN ${P}products p ON p.id = b.id_product
		   LEFT JOIN ${P}products_variants v ON v.id = b.id_variant AND b.id_variant > 0
		  WHERE b.id_bundle = ? AND b.is_optional = 0 ORDER BY b.id_product, b.id_variant`,
		[it.id_product]
	);
	const asm = doc.type === "assembly";
	const type = asm ? "bundle_assembly" : "bundle_disassembly";
	let kitCost = 0;
	let known = true;
	for (const c of comps) {
		if (!Number(c.track_inventory) || ["service", "digital", "gift_card"].includes(c.type)) continue;
		const q = Math.round(it.qty * Number(c.qty) * 1000) / 1000;
		if (c.cost === null) known = false;
		else kitCost += Number(c.cost) * Number(c.qty);
		await stock.adjust(conn, { ...common, idProduct: c.id_product, idVariant: c.id_variant, idWarehouse: doc.id_warehouse, delta: asm ? -q : q, type, costPrice: asm ? null : c.cost });
	}
	await stock.adjust(conn, { ...common, idWarehouse: doc.id_warehouse, delta: asm ? it.qty : -it.qty, type, costPrice: asm && known ? Math.round(kitCost * 10000) / 10000 : null });
}

// ═══ ОТРИМАННЯ ПЕРЕМІЩЕННЯ З ТРАНЗИТОМ (D8) ═══════════
async function receive(id, body, ctx) {
	const cfg = await settings.get("stock");
	await tx(async (conn) => {
		const [[doc]] = await conn.query(`SELECT * FROM ${P}products_stock_documents WHERE id = ? FOR UPDATE`, [id]);
		if (!doc) throw httpErr(404, "Not found");
		if (doc.type !== "transfer" || doc.status !== "in_transit") throw httpErr(409, "Document is not in transit");
		if (Number(body.version) !== Number(doc.version)) throw httpErr(409, "Document was changed by someone else", null, { code: "version_conflict", version: doc.version });
		const [rawItems] = await conn.query(`SELECT * FROM ${P}products_stock_documents_items WHERE id_document = ?`, [id]);
		const items = rawItems
			.map((it) => ({ ...it, qty: Number(it.qty), serials: typeof it.serials === "string" ? JSON.parse(it.serials) : it.serials || [] }))
			.sort((a, b) => a.id_product - b.id_product || a.id_variant - b.id_variant || a.id - b.id);
		const base = { refType: REF, refId: id, idUser: ctx.idUser, comment: doc.number };
		for (const [i, it] of items.entries()) {
			const f = `items.${i}`;
			const common = { ...base, idProduct: it.id_product, idVariant: it.id_variant };
			if (cfg.track_batches && it.batch_no) {
				await batchOut(conn, it, doc.id_warehouse_transit, it.qty, f);
				await batchIn(conn, it, doc.id_warehouse_to, it.qty);
			}
			if (cfg.track_serials && it.serials.length) await serialsMove(conn, it, doc.id_warehouse_transit, doc.id_warehouse_to, "in_stock", f);
			await stock.adjust(conn, { ...common, idWarehouse: doc.id_warehouse_transit, delta: -it.qty, type: "transfer_out" });
			await stock.adjust(conn, { ...common, idWarehouse: doc.id_warehouse_to, delta: it.qty, type: "transfer_in" });
			if (it.id_location) await conn.query(`UPDATE ${P}products_stock SET id_location = ? WHERE id_product = ? AND id_variant = ? AND id_warehouse = ?`, [it.id_location, it.id_product, it.id_variant, doc.id_warehouse_to]);
		}
		await conn.query(`UPDATE ${P}products_stock_documents SET status = 'posted', date_received = NOW(), id_user_received = ?, version = version + 1 WHERE id = ?`, [ctx.idUser, id]);
	});
	return { ok: true };
}

// ═══ СКАСУВАННЯ (СТОРНУВАННЯ) ══════════════════════════
async function cancel(id, body, ctx) {
	const cfg = await settings.get("stock");
	let docType = null;
	const res = await tx(async (conn) => {
		const [[doc]] = await conn.query(`SELECT * FROM ${P}products_stock_documents WHERE id = ? FOR UPDATE`, [id]);
		if (!doc) throw httpErr(404, "Not found");
		docType = doc.type;
		if (doc.status !== "posted" && doc.status !== "in_transit") throw httpErr(409, "Only posted documents can be cancelled");
		// Де товар переміщення зараз: у дорозі — на транзитному складі, отримано — на складі-отримувачі
		const curWh = doc.status === "in_transit" ? doc.id_warehouse_transit : doc.id_warehouse_to;
		if (Number(body.version) !== Number(doc.version)) throw httpErr(409, "Document was changed by someone else", null, { code: "version_conflict", version: doc.version });

		// Видані предмети, які вже списали або передали, — спершу скасувати ті рухи
		if (doc.type === "issue") await require("../../accounting/in-use").cancelled(conn, id);

		// Сторнуємо саме ті рухи, що створило проведення (у зворотному порядку)
		const [moves] = await conn.query(
			`SELECT * FROM ${P}products_stock_movements WHERE ref_type = ? AND ref_id = ? AND qty_before IS NOT NULL ORDER BY id DESC`,
			[REF, id]
		);
		const original = moves.filter((m) => !String(m.comment || "").startsWith("REVERSAL"));
		for (const m of original.sort((a, b) => a.id_product - b.id_product || a.id_variant - b.id_variant || b.id - a.id)) {
			await stock.adjust(conn, {
				idProduct: m.id_product,
				idVariant: m.id_variant,
				idWarehouse: m.id_warehouse,
				field: m.field,
				delta: -Number(m.qty),
				type: m.type,
				idBatch: m.id_batch,
				refType: REF,
				refId: id,
				idUser: ctx.idUser,
				comment: "REVERSAL " + doc.number,
			});
		}

		// Скасована переоцінка не бере участі в оцінці: товари перераховуються без неї
		if (doc.type === "revaluation") await require("../../accounting/inventory").markDocument(conn, id);

		// Партії та серійники — у вихідний стан
		const [rawItems] = await conn.query(`SELECT * FROM ${P}products_stock_documents_items WHERE id_document = ?`, [id]);
		for (const [i, raw] of rawItems.entries()) {
			const it = { ...raw, qty: Number(raw.qty), serials: typeof raw.serials === "string" ? JSON.parse(raw.serials) : raw.serials || [] };
			const f = `items.${i}`;
			if (cfg.track_batches && it.batch_no) {
				if (doc.type === "receipt" || doc.type === "return") await batchOut(conn, it, doc.id_warehouse, it.qty, f);
				if (pick(OUT_TYPES, doc.type)) await batchIn(conn, it, doc.id_warehouse, it.qty);
				if (doc.type === "transfer") {
					await batchOut(conn, it, curWh, it.qty, f);
					await batchIn(conn, it, doc.id_warehouse, it.qty);
				}
			}
			if (cfg.track_serials && it.serials.length) {
				if (doc.type === "receipt" || doc.type === "return") {
					const [r] = await conn.query(
						`DELETE FROM ${P}products_stock_serials WHERE id_product = ? AND serial IN (?) AND id_warehouse = ? AND status = 'in_stock'`,
						[it.id_product, it.serials, doc.id_warehouse]
					);
					if (r.affectedRows !== it.serials.length) throw httpErr(409, "Some serial numbers were already sold or moved", [{ field: f, message: "serials are not in stock anymore" }]);
				}
				if (pick(OUT_TYPES, doc.type)) {
					const was = OUT_TYPES[doc.type];
					await conn.query(`UPDATE ${P}products_stock_serials SET status = 'in_stock' WHERE id_product = ? AND serial IN (?) AND status = ?`, [it.id_product, it.serials, was]);
				}
				if (doc.type === "transfer") await serialsMove(conn, it, curWh, doc.id_warehouse, "in_stock", f);
			}
		}

		await conn.query(`UPDATE ${P}products_stock_documents SET status = 'cancelled', version = version + 1 WHERE id = ?`, [id]);
		return { ok: true };
	});

	// Надходження змінило собівартість (і ціни "за формулою") — повертаємо їх тим самим пакетом.
	// Поля, які вже змінили після документа (наступне надходження, ручна правка), не чіпаємо.
	if (docType === "receipt") {
		const batch = await history.findBatch((b) => b.source === "receipt" && b.meta && Number(b.meta.id_document) === Number(id));
		if (batch) {
			try {
				const r = await history.revertBatch(batch, ctx.idUser);
				res.cost_reverted = r.reverted;
				res.cost_skipped = r.skipped;
			} catch (e) {
				if (e.code !== "reverted") logging.error("[receipt cancel] cost revert", e.message);
			}
		}
	}
	// Скасоване надходження / повернення постачальнику — запис взаєморозрахунків знімається (F5)
	await require("../../finance/settlements").syncStockDocNow(Number(id));
	return res;
}

// ═══ ЖУРНАЛ РУХУ ═══════════════════════════════════════
const MOVE_TYPES = ["receipt", "sale", "return", "transfer_in", "transfer_out", "adjustment", "writeoff", "issue", "supplier_return", "inventory", "revaluation", "reserve", "unreserve", "bundle_assembly", "bundle_disassembly", "processing_out", "processing_in"];

async function movements(q, idLang, perms, req) {
	const langs = await descriptions.contentLanguages();
	const primary = langs[0] ? langs[0].id : idLang;
	const size = Math.min(Math.max(parseInt(q.size, 10) || 100, 1), 500);
	const page = Math.max(parseInt(q.page, 10) || 1, 1);
	const wc = scope.clause(req, "warehouses", "m.id_warehouse");
	const where = [`1 = 1${wc.sql}`];
	const params = [...wc.params];
	if (parseInt(q.id_product, 10) > 0) {
		where.push("m.id_product = ?");
		params.push(parseInt(q.id_product, 10));
	}
	if (parseInt(q.id_warehouse, 10) > 0) {
		where.push("m.id_warehouse = ?");
		params.push(parseInt(q.id_warehouse, 10));
	}
	if (MOVE_TYPES.includes(q.type)) {
		where.push("m.type = ?");
		params.push(q.type);
	}
	if (/^\d{4}-\d{2}-\d{2}$/.test(q.date_from || "")) {
		where.push("m.date_add >= ?");
		params.push(q.date_from + " 00:00:00");
	}
	if (/^\d{4}-\d{2}-\d{2}$/.test(q.date_to || "")) {
		where.push("m.date_add <= ?");
		params.push(q.date_to + " 23:59:59.999");
	}
	if (String(q.search || "").trim()) {
		const like = likeOf(String(q.search).trim());
		where.push(`(p.sku LIKE ? OR EXISTS (SELECT 1 FROM ${P}products_description x WHERE x.id_product = m.id_product AND x.name LIKE ?))`);
		params.push(like, like);
	}

	const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM ${P}products_stock_movements m JOIN ${P}products p ON p.id = m.id_product WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(
		`SELECT m.id, m.id_product, m.id_variant, m.type, m.field, m.qty, m.qty_before, m.qty_after, ${perms.cost ? "m.cost_price," : ""}
		        m.ref_type, m.ref_id, m.comment, m.date_add,
		        p.sku, v.sku AS variant_sku, w.code AS warehouse,
		        COALESCE(NULLIF(d.name, ''), dp.name, CONCAT('#', p.id)) AS name,
		        NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name,
		        sd.number AS document_number
		   FROM ${P}products_stock_movements m
		   JOIN ${P}products p ON p.id = m.id_product
		   LEFT JOIN ${P}products_variants v ON v.id = m.id_variant
		   JOIN ${P}products_warehouses w ON w.id = m.id_warehouse
		   LEFT JOIN ${P}products_description d  ON d.id_product = p.id AND d.id_lang = ?
		   LEFT JOIN ${P}products_description dp ON dp.id_product = p.id AND dp.id_lang = ?
		   LEFT JOIN ${P}users u ON u.id = m.id_user
		   LEFT JOIN ${P}products_stock_documents sd ON m.ref_type = '${REF}' AND sd.id = m.ref_id
		  WHERE ${where.join(" AND ")}
		  ORDER BY m.id DESC
		  LIMIT ? OFFSET ?`,
		[idLang, primary, ...params, size, (page - 1) * size]
	);
	return { last_page: Math.max(Math.ceil(total / size), 1), last_row: total, data: rows };
}

module.exports = { PREFIX, KIT_TYPES, assertAccess, list, get, saveDraft, removeDraft, post, receive, cancel, movements, MOVE_TYPES };