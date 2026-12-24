"use strict";
const { isEmail } = require("../../../helpers/security");

/**
 * Замовлення постачальникам (закупівлі).
 *   Чернетка → Надіслано (постачальнику, email з таблицею позицій) → Підтверджено → Частково отримано → Отримано; або Скасовано.
 *   - Надіслано / підтверджено: замовлена кількість стає "в дорозі" (products_stock.incoming) на складі замовлення —
 *     її бачать "Що дозамовити" й залишки товару.
 *   - Приймання: кількість отриманого за рядками → документ надходження (чернетка або одразу проведений)
 *     з цінами замовлення як собівартістю; "в дорозі" зменшується на прийняте. Отримано все — статус "Отримано".
 *   - Скасування — знімає з "в дорозі" те, що ще не прийшло.
 * Створюються вручну або з "Що дозамовити" (групування постачальник × склад × валюта).
 * Таблиці створюються самі: <prefix>products_purchase_orders, <prefix>products_purchase_orders_items.
 */
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const scope = require("../../authorization/access-scope");
const stock = require("./stock");
const docs = require("./stock-documents");
const { nextSequence } = require("./sku");

const P = config.get("configDatabase").prefix;
const T = { po: `${P}products_purchase_orders`, items: `${P}products_purchase_orders_items` };
const STATUSES = ["draft", "sent", "confirmed", "partial", "received", "cancelled"];
// Статуси, у яких незаотримане рахується "в дорозі"
const OPEN = ["sent", "confirmed", "partial"];

function httpErr(status, message, errors) {
	return Object.assign(new Error(message), { status, errors });
}
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

let ready = false;
async function ensureSchema() {
	if (ready) return;
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.po} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  number VARCHAR(32) NOT NULL,
	  status ENUM('draft','sent','confirmed','partial','received','cancelled') NOT NULL DEFAULT 'draft',
	  version INT UNSIGNED NOT NULL DEFAULT 1,
	  id_supplier INT UNSIGNED NULL,
	  id_warehouse INT UNSIGNED NOT NULL,
	  currency CHAR(3) NULL,
	  expected_date DATE NULL,
	  external_number VARCHAR(64) NULL COMMENT 'номер підтвердження / рахунку постачальника',
	  comment TEXT NULL,
	  total DECIMAL(15,2) NOT NULL DEFAULT 0,
	  receipts JSON NULL COMMENT 'id документів надходження',
	  id_user_add INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  date_sent DATETIME NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_number (number),
	  KEY idx_list (status, date_add),
	  KEY idx_supplier (id_supplier)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.items} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_po INT UNSIGNED NOT NULL,
	  id_product INT UNSIGNED NOT NULL,
	  id_variant INT UNSIGNED NOT NULL DEFAULT 0,
	  supplier_sku VARCHAR(64) NULL,
	  qty DECIMAL(15,3) NOT NULL,
	  qty_received DECIMAL(15,3) NOT NULL DEFAULT 0,
	  price DECIMAL(15,4) NULL,
	  id_unit INT UNSIGNED NULL,
	  unit_factor DECIMAL(18,6) NOT NULL DEFAULT 1,
	  qty_unit DECIMAL(15,3) NULL,
	  price_unit DECIMAL(15,4) NULL,
	  PRIMARY KEY (id),
	  KEY idx_po (id_po),
	  KEY idx_product (id_product, id_variant)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	ready = true;
}

async function tx(fn) {
	await ensureSchema();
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

/* ─── Список і картка ─── */

/** Доступ до замовлення за складом надходження (склади користувача) */
async function assertAccess(req, id) {
	if (!scope.allowed(req, "warehouses")) return;
	const [[po]] = await pool.query(`SELECT id_warehouse FROM ${T.po} WHERE id = ?`, [id]);
	if (!po) throw httpErr(404, "Not found");
	scope.assert(req, "warehouses", po.id_warehouse);
}

async function list(q = {}, req) {
	await ensureSchema();
	const wc = scope.clause(req, "warehouses", "po.id_warehouse");
	const where = [`1 = 1${wc.sql}`];
	const args = [...wc.params];
	if (STATUSES.includes(q.status)) {
		where.push("po.status = ?");
		args.push(q.status);
	} else if (q.status === "open") where.push("po.status IN ('sent','confirmed','partial')");
	const idSup = parseInt(q.id_supplier, 10);
	if (idSup) {
		where.push("po.id_supplier = ?");
		args.push(idSup);
	}
	const s = String(q.search || "").trim().slice(0, 64);
	if (s) {
		where.push("(po.number LIKE ? OR po.external_number LIKE ? OR s.name LIKE ?)");
		args.push(`%${s}%`, `%${s}%`, `%${s}%`);
	}
	const [rows] = await pool.query(
		`SELECT po.id, po.number, po.status, po.currency, po.total, po.expected_date, po.date_add, po.date_sent, po.external_number,
		        s.name AS supplier, w.name AS warehouse,
		        (SELECT COALESCE(SUM(i.qty), 0) FROM ${T.items} i WHERE i.id_po = po.id) AS qty,
		        (SELECT COALESCE(SUM(LEAST(i.qty_received, i.qty)), 0) FROM ${T.items} i WHERE i.id_po = po.id) AS qty_received
		   FROM ${T.po} po
		   LEFT JOIN ${P}products_suppliers s ON s.id = po.id_supplier
		   LEFT JOIN ${P}products_warehouses w ON w.id = po.id_warehouse
		  WHERE ${where.join(" AND ")}
		  ORDER BY po.id DESC LIMIT 2000`,
		args
	);
	return { ok: true, rows: rows.map((r) => ({ ...r, total: Number(r.total), qty: Number(r.qty), qty_received: Number(r.qty_received), overdue: r.expected_date && OPEN.includes(r.status) && new Date(r.expected_date) < new Date(new Date().toDateString()) })) };
}

async function get(id, idLang = 1, perms = {}) {
	await ensureSchema();
	const [[po]] = await pool.query(
		`SELECT po.*, s.name AS supplier, s.email AS supplier_email, s.contact_person, w.name AS warehouse
		   FROM ${T.po} po LEFT JOIN ${P}products_suppliers s ON s.id = po.id_supplier LEFT JOIN ${P}products_warehouses w ON w.id = po.id_warehouse
		  WHERE po.id = ?`,
		[id]
	);
	if (!po) throw httpErr(404, "Not found");
	const [items] = await pool.query(
		`SELECT i.*, COALESCE(v.sku, p.sku) AS sku,
		        COALESCE((SELECT NULLIF(d.name, '') FROM ${P}products_description d WHERE d.id_product = i.id_product AND d.id_lang = ?),
		                 (SELECT d2.name FROM ${P}products_description d2 WHERE d2.id_product = i.id_product ORDER BY d2.id_lang LIMIT 1)) AS name
		   FROM ${T.items} i
		   JOIN ${P}products p ON p.id = i.id_product
		   LEFT JOIN ${P}products_variants v ON v.id = i.id_variant AND i.id_variant > 0
		  WHERE i.id_po = ? ORDER BY i.id`,
		[idLang, id]
	);
	const labels = await variantLabels(items.filter((i) => i.id_variant).map((i) => i.id_variant), idLang);
	const unitsOf = await require("./units").forProducts(items.map((i) => i.id_product), idLang);
	let receipts = [];
	const ids = parseJson(po.receipts, []);
	if (ids.length) [receipts] = await pool.query(`SELECT id, number, status, date_document FROM ${P}products_stock_documents WHERE id IN (?) ORDER BY id`, [ids]);
	return {
		...po,
		total: Number(po.total),
		receipts,
		items: items.map((i) => ({
			id: i.id,
			id_product: i.id_product,
			id_variant: i.id_variant,
			name: i.name || "#" + i.id_product,
			variant_label: labels.get(i.id_variant) || null,
			sku: i.sku,
			supplier_sku: i.supplier_sku,
			qty: Number(i.qty),
			qty_received: Number(i.qty_received),
			price: perms.cost === false ? null : i.price === null ? null : Number(i.price),
			// Одиниця замовлення: кількість і ціна в ній; база — qty / price
			id_unit: i.id_unit ? Number(i.id_unit) : null,
			unit_factor: Number(i.unit_factor) || 1,
			qty_unit: i.qty_unit === null ? Number(i.qty) : Number(i.qty_unit),
			price_unit: perms.cost === false ? null : i.price_unit !== null ? Number(i.price_unit) : i.price === null ? null : Number(i.price),
			unit: unitSymbol(unitsOf.get(Number(i.id_product)), i.id_unit),
			units: unitChoices(unitsOf.get(Number(i.id_product))),
		})),
	};
}

/** Скорочення одиниці рядка (альтернативної або базової) */
function unitSymbol(pu, idUnit) {
	if (!pu) return "";
	if (idUnit) {
		const a = pu.alt.find((x) => x.id_unit === Number(idUnit));
		if (a) return a.symbol;
	}
	return pu.base ? pu.base.symbol : "";
}
/** Одиниці для вибору в рядку: базова (factor 1) і альтернативні */
function unitChoices(pu) {
	if (!pu || !pu.base) return [];
	return [{ id: null, symbol: pu.base.symbol, name: pu.base.name, factor: 1, purchase: false }, ...pu.alt.map((a) => ({ id: a.id_unit, symbol: a.symbol, name: a.name, factor: Number(a.factor), purchase: a.is_purchase }))];
}

const parseJson = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};

async function variantLabels(ids, idLang) {
	const out = new Map();
	if (!ids.length) return out;
	const [rows] = await pool.query(
		`SELECT vv.id_variant, GROUP_CONCAT(COALESCE(NULLIF(d.name, ''), d2.name) ORDER BY vv.id_attribute SEPARATOR ' / ') AS label
		   FROM ${P}products_variant_values vv
		   LEFT JOIN ${P}products_attribute_values_description d ON d.id_attribute_value = vv.id_attribute_value AND d.id_lang = ?
		   LEFT JOIN ${P}products_attribute_values_description d2 ON d2.id_attribute_value = vv.id_attribute_value AND d2.id_lang = (SELECT MIN(id_lang) FROM ${P}products_attribute_values_description WHERE id_attribute_value = vv.id_attribute_value)
		  WHERE vv.id_variant IN (?) GROUP BY vv.id_variant`,
		[idLang, ids]
	);
	rows.forEach((r) => out.set(r.id_variant, r.label));
	return out;
}

/* ─── Збереження ─── */

function validate(b) {
	const errors = [];
	const h = b.header || {};
	const header = {
		id_supplier: parseInt(h.id_supplier, 10) || null,
		id_warehouse: parseInt(h.id_warehouse, 10) || 0,
		currency: /^[A-Z]{3}$/.test(String(h.currency || "")) ? h.currency : null,
		expected_date: /^\d{4}-\d{2}-\d{2}$/.test(String(h.expected_date || "")) ? h.expected_date : null,
		external_number: String(h.external_number || "").trim().slice(0, 64) || null,
		comment: String(h.comment || "").trim().slice(0, 4000) || null,
	};
	if (!header.id_warehouse) errors.push({ field: "header.id_warehouse", message: "required" });
	const items = (Array.isArray(b.items) ? b.items : [])
		.map((it) => ({
			id_product: parseInt(it.id_product, 10) || 0,
			id_variant: parseInt(it.id_variant, 10) || 0,
			supplier_sku: String(it.supplier_sku || "").trim().slice(0, 64) || null,
			qty: r3(it.qty),
			price: it.price === null || it.price === undefined || it.price === "" ? null : Math.max(0, Number(it.price)),
			id_unit: parseInt(it.id_unit, 10) || null,
		}))
		.filter((it) => it.id_product > 0);
	if (!items.length) errors.push({ field: "items", message: "required" });
	items.forEach((it, i) => {
		if (!(it.qty > 0)) errors.push({ field: `items.${i}.qty`, message: "must be > 0" });
		if (it.price !== null && !Number.isFinite(it.price)) errors.push({ field: `items.${i}.price`, message: "invalid" });
	});
	const keys = items.map((it) => `${it.id_product}:${it.id_variant}`);
	if (new Set(keys).size !== keys.length) errors.push({ field: "items", message: "duplicate lines" });
	return { errors, header, items };
}

/**
 * Зберегти. Чернетка — усе; відкрите замовлення — лише ціни, дата, номер постачальника, коментар
 * (кількості відкритого не змінюються: від них залежить "в дорозі" й приймання).
 */
async function save(id, b, ctx) {
	const v = validate(b);
	if (v.errors.length) throw httpErr(400, "Validation failed", v.errors);
	const h = v.header;
	return tx(async (conn) => {
		// Одиниця замовлення: кількість і ціна з форми — в ній; у базу — кількість × коефіцієнт, ціна / коефіцієнт
		const units = require("./units");
		for (const it of v.items) {
			it.unit_factor = Number(await units.factorOf(it.id_product, it.id_unit, conn));
			if (it.unit_factor === 1) it.id_unit = null;
			it.qty_unit = it.qty;
			it.price_unit = it.price;
			it.qty = r3(it.qty_unit * it.unit_factor);
			it.price = it.price_unit === null ? null : Math.round((it.price_unit / it.unit_factor) * 10000) / 10000;
		}
		// Без права на собівартість ціни не приходять з форми — лишаються ті, що були
		if (id && ctx.cost === false) {
			const [old] = await conn.query(`SELECT id_product, id_variant, price, unit_factor FROM ${T.items} WHERE id_po = ?`, [id]);
			const prev = new Map(old.map((o) => [`${o.id_product}:${o.id_variant}`, o.price === null ? null : Number(o.price)]));
			v.items.forEach((it) => {
				it.price = prev.has(`${it.id_product}:${it.id_variant}`) ? prev.get(`${it.id_product}:${it.id_variant}`) : null;
				it.price_unit = it.price === null ? null : Math.round(it.price * it.unit_factor * 10000) / 10000;
			});
		} else if (ctx.cost === false) v.items.forEach((it) => ((it.price = null), (it.price_unit = null)));
		const total = r2(v.items.reduce((s, it) => s + (it.price || 0) * it.qty, 0));
		if (id) {
			const [[cur]] = await conn.query(`SELECT * FROM ${T.po} WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "Not found");
			if (Number(b.version) !== Number(cur.version)) throw Object.assign(httpErr(409, "Document was changed by someone else"), { code: "version_conflict" });
			if (cur.status === "draft") {
				await conn.query(`UPDATE ${T.po} SET id_supplier = ?, id_warehouse = ?, currency = ?, expected_date = ?, external_number = ?, comment = ?, total = ?, version = version + 1, date_edit = NOW() WHERE id = ?`, [
					h.id_supplier, h.id_warehouse, h.currency, h.expected_date, h.external_number, h.comment, total, id,
				]);
				await conn.query(`DELETE FROM ${T.items} WHERE id_po = ?`, [id]);
				await insertItems(conn, id, v.items);
			} else if (OPEN.includes(cur.status)) {
				// Відкрите замовлення: кількість і одиниця незмінні; нова ціна — в одиниці рядка
				const [items] = await conn.query(`SELECT id, id_product, id_variant, qty, unit_factor FROM ${T.items} WHERE id_po = ?`, [id]);
				let t = 0;
				for (const it of items) {
					const nv = v.items.find((x) => x.id_product === it.id_product && x.id_variant === it.id_variant);
					const f = Number(it.unit_factor) || 1;
					const priceUnit = nv ? nv.price_unit : null;
					const price = priceUnit === null ? null : Math.round((priceUnit / f) * 10000) / 10000;
					t += (price || 0) * Number(it.qty);
					await conn.query(`UPDATE ${T.items} SET price = ?, price_unit = ?, supplier_sku = ? WHERE id = ?`, [price, priceUnit, nv ? nv.supplier_sku : null, it.id]);
				}
				await conn.query(`UPDATE ${T.po} SET expected_date = ?, external_number = ?, comment = ?, total = ?, version = version + 1, date_edit = NOW() WHERE id = ?`, [h.expected_date, h.external_number, h.comment, r2(t), id]);
			} else throw httpErr(409, "Closed purchase order cannot be edited");
		} else {
			const seq = await nextSequence("purchase_order", conn);
			const number = `PO-${new Date().getFullYear()}-${String(seq).padStart(6, "0")}`;
			const [r] = await conn.query(
				`INSERT INTO ${T.po} (number, status, id_supplier, id_warehouse, currency, expected_date, external_number, comment, total, id_user_add, date_add, date_edit) VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
				[number, h.id_supplier, h.id_warehouse, h.currency, h.expected_date, h.external_number, h.comment, total, ctx.idUser || null]
			);
			id = r.insertId;
			await insertItems(conn, id, v.items);
		}
		const [[{ version }]] = await conn.query(`SELECT version FROM ${T.po} WHERE id = ?`, [id]);
		return { id, version };
	});
}

async function insertItems(conn, id, items) {
	if (!items.length) return;
	await conn.query(`INSERT INTO ${T.items} (id_po, id_product, id_variant, supplier_sku, qty, price, id_unit, unit_factor, qty_unit, price_unit) VALUES ?`, [
		items.map((it) => [id, it.id_product, it.id_variant, it.supplier_sku, it.qty, it.price, it.id_unit || null, it.unit_factor || 1, it.qty_unit ?? it.qty, it.price_unit ?? it.price]),
	]);
}

/** "В дорозі": sign +1 — додати незаотримане, −1 — зняти */
async function incoming(conn, po, items, sign, ctx, comment) {
	const list = [...items].sort((a, b) => a.id_product - b.id_product || a.id_variant - b.id_variant);
	for (const it of list) {
		const left = r3(Number(it.qty) - Number(it.qty_received));
		if (left <= 0) continue;
		await stock.adjust(conn, { idProduct: it.id_product, idVariant: it.id_variant, idWarehouse: po.id_warehouse, field: "incoming", delta: sign * left, type: "adjustment", refType: "purchase_order", refId: po.id, idUser: ctx.idUser, comment });
	}
}

/** Зміна статусу: draft → sent/confirmed, sent → confirmed, відкрите → cancelled */
async function setStatus(id, status, b, ctx) {
	if (!["sent", "confirmed", "cancelled"].includes(status)) throw httpErr(400, "Invalid status");
	return tx(async (conn) => {
		const [[po]] = await conn.query(`SELECT * FROM ${T.po} WHERE id = ? FOR UPDATE`, [id]);
		if (!po) throw httpErr(404, "Not found");
		if (Number(b.version) !== Number(po.version)) throw Object.assign(httpErr(409, "Document was changed by someone else"), { code: "version_conflict" });
		const [items] = await conn.query(`SELECT * FROM ${T.items} WHERE id_po = ?`, [id]);
		if (status === "cancelled") {
			if (!["draft", ...OPEN].includes(po.status)) throw httpErr(409, "Purchase order is already closed");
			if (OPEN.includes(po.status)) await incoming(conn, po, items, -1, ctx, po.number);
		} else {
			if (!items.length) throw httpErr(400, "Purchase order has no lines");
			if (po.status === "draft") await incoming(conn, po, items, +1, ctx, po.number);
			else if (!(po.status === "sent" && status === "confirmed")) throw httpErr(409, "Invalid status change");
		}
		await conn.query(`UPDATE ${T.po} SET status = ?, date_sent = IF(? = 'sent' AND date_sent IS NULL, NOW(), date_sent), version = version + 1, date_edit = NOW() WHERE id = ?`, [status, status, id]);
		return { ok: true };
	});
}

/**
 * Приймання: lines [{ id (рядок замовлення), qty (прийнято), qty_rejected (брак — на склад не йде), qty_doc (за накладною
 * постачальника), price (фактична ціна), reason, note }] → документ надходження на склад замовлення. Розбіжності
 * кількості, якості й ціни записує controllers/purchasing/discrepancies.js; брак лишається "в дорозі" до заміни або завершення.
 * (post=true — одразу проведений: залишок і собівартість змінюються зараз). "В дорозі" зменшується на прийняте.
 */
async function receive(id, b, ctx) {
	await ensureSchema();
	await require("../../purchasing/common").ready();
	const [[po]] = await pool.query(`SELECT * FROM ${T.po} WHERE id = ?`, [id]);
	if (!po) throw httpErr(404, "Not found");
	if (!OPEN.includes(po.status)) throw httpErr(409, "Only sent or confirmed purchase orders can be received");
	if (Number(b.version) !== Number(po.version)) throw Object.assign(httpErr(409, "Document was changed by someone else"), { code: "version_conflict" });
	const [items] = await pool.query(`SELECT * FROM ${T.items} WHERE id_po = ?`, [id]);
	// Кількість приймання — в одиниці рядка замовлення; на склад — у базовій (× коефіцієнт)
	const want = new Map((Array.isArray(b.lines) ? b.lines : []).map((l) => [parseInt(l.id, 10), l]));
	const base = (v, f) => (v === null || v === undefined || v === "" ? null : Math.max(0, r3(Number(v) * f)));
	const checked = items
		.filter((it) => want.has(it.id))
		.map((it) => {
			const l = want.get(it.id);
			const f = Number(it.unit_factor) || 1;
			const fact = ctx.perms && ctx.perms.cost && l.price !== null && l.price !== undefined && l.price !== "" ? Math.round((Math.max(0, Number(l.price)) / f) * 10000) / 10000 : null;
			return { it, qty: base(l.qty, f) || 0, rejected: base(l.qty_rejected, f) || 0, doc: base(l.qty_doc, f), price: fact, reason: l.reason, note: l.note };
		});
	const lines = checked.filter((x) => x.qty > 0);
	if (!lines.length && !checked.some((x) => x.rejected > 0)) throw httpErr(400, "Validation failed", [{ field: "lines", message: "nothing to receive" }]);
	if (checked.some((x) => ![x.qty, x.rejected, x.doc || 0, x.price || 0].every(Number.isFinite))) throw httpErr(400, "Validation failed", [{ field: "lines", message: "invalid number" }]);
	const discrepancies = require("../../purchasing/discrepancies");
	if (!lines.length) {
		// Усе забраковано: надходження немає, лише запис про розбіжності
		await discrepancies.record(null, { po, checked, id_document: null, idUser: ctx.idUser });
		return { ok: true, id_document: null, posted: false };
	}

	// Зайняти версію: два одночасні приймання не створять два надходження; якщо документ не створено — повернути
	const [took] = await pool.query(`UPDATE ${T.po} SET version = version + 1 WHERE id = ? AND version = ?`, [id, po.version]);
	if (!took.affectedRows) throw Object.assign(httpErr(409, "Document was changed by someone else"), { code: "version_conflict" });
	const untake = async (e) => {
		await pool.query(`UPDATE ${T.po} SET version = ? WHERE id = ? AND version = ?`, [po.version, id, Number(po.version) + 1]);
		throw e;
	};
	// 1) Документ надходження: ціни замовлення — собівартість, номер замовлення — у номері постачальника
	const doc = await docs.saveDraft(
		null,
		{
			header: { type: "receipt", id_warehouse: po.id_warehouse, id_supplier: po.id_supplier, currency: po.currency, external_number: po.external_number || po.number, date_document: new Date().toISOString().slice(0, 10), comment: `${po.number}` },
			items: lines.map((x) => ({ id_product: x.it.id_product, id_variant: x.it.id_variant, qty: x.qty, cost_price: x.price !== null ? x.price : x.it.price === null ? null : Number(x.it.price) })),
		},
		// Собівартість — із замовлення, тому записується й тоді, коли комірник не бачить цін
		{ idUser: ctx.idUser, perms: { ...ctx.perms, cost: true } }
	).catch(untake);
	let posted = false;
	if (b.post) {
		// Для надходження є маршрут погодження — документ лишається чернеткою, його подають на погодження зі сторінки документа
		posted = await docs
			.post(doc.id, { version: doc.version }, { idUser: ctx.idUser })
			.then(() => true)
			.catch(async (e) => {
				if (e.code === "approval_required") return false;
				// Не проведено (серійники, партії…) — чернетка прибирається, приймання можна повторити
				await docs.removeDraft(doc.id).catch(() => {});
				return untake(e);
			});
	}
	// 2) Замовлення: прийнято, "в дорозі" менше, статус
	await tx(async (conn) => {
		const [[cur]] = await conn.query(`SELECT * FROM ${T.po} WHERE id = ? FOR UPDATE`, [id]);
		const sorted = [...lines].sort((a, b2) => a.it.id_product - b2.it.id_product || a.it.id_variant - b2.it.id_variant);
		for (const x of sorted) {
			const left = Math.max(0, r3(Number(x.it.qty) - Number(x.it.qty_received)));
			const off = Math.min(left, x.qty);
			if (off > 0) await stock.adjust(conn, { idProduct: x.it.id_product, idVariant: x.it.id_variant, idWarehouse: cur.id_warehouse, field: "incoming", delta: -off, type: "adjustment", refType: "purchase_order", refId: id, idUser: ctx.idUser, comment: cur.number });
			await conn.query(`UPDATE ${T.items} SET qty_received = qty_received + ? WHERE id = ?`, [x.qty, x.it.id]);
		}
		const [[left]] = await conn.query(`SELECT COALESCE(SUM(GREATEST(qty - qty_received, 0)), 0) AS n FROM ${T.items} WHERE id_po = ?`, [id]);
		const receipts = [...parseJson(cur.receipts, []), doc.id];
		await conn.query(`UPDATE ${T.po} SET status = ?, receipts = ?, version = version + 1, date_edit = NOW() WHERE id = ?`, [Number(left.n) > 0 ? "partial" : "received", JSON.stringify(receipts), id]);
		await discrepancies.record(conn, { po, checked, id_document: doc.id, idUser: ctx.idUser });
	});
	return { ok: true, id_document: doc.id, posted };
}

/** Завершити з недостачею: решта не прийде — знімається з "в дорозі", нестача лишається в розбіжностях */
async function finish(id, b, ctx) {
	const discrepancies = require("../../purchasing/discrepancies");
	await require("../../purchasing/common").ready();
	return tx(async (conn) => {
		const [[po]] = await conn.query(`SELECT * FROM ${T.po} WHERE id = ? FOR UPDATE`, [id]);
		if (!po) throw httpErr(404, "Not found");
		if (Number(b.version) !== Number(po.version)) throw Object.assign(httpErr(409, "Document was changed by someone else"), { code: "version_conflict" });
		if (po.status !== "partial") throw httpErr(409, "Invalid status change");
		const [items] = await conn.query(`SELECT * FROM ${T.items} WHERE id_po = ?`, [id]);
		await incoming(conn, po, items, -1, ctx, po.number);
		await discrepancies.recordShort(conn, { po, items, note: b.note, idUser: ctx.idUser });
		await conn.query(`UPDATE ${T.po} SET status = 'received', version = version + 1, date_edit = NOW() WHERE id = ?`, [id]);
		return { ok: true };
	});
}

async function remove(id) {
	return tx(async (conn) => {
		const [[po]] = await conn.query(`SELECT status FROM ${T.po} WHERE id = ? FOR UPDATE`, [id]);
		if (!po) throw httpErr(404, "Not found");
		if (po.status !== "draft") throw httpErr(409, "Only drafts can be deleted — cancel the purchase order instead");
		await conn.query(`DELETE FROM ${T.items} WHERE id_po = ?`, [id]);
		await conn.query(`DELETE FROM ${T.po} WHERE id = ?`, [id]);
		return { ok: true };
	});
}

/* ─── Надсилання постачальнику ─── */

/** HTML замовлення (лист постачальнику й друк) */
function html(po, t) {
	const esc = (v) => String(v == null ? "" : v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
	const money = (v) => (v === null || v === undefined ? "—" : Number(v).toFixed(2));
	const cell = (v, right, tag = "td", extra = "") => `<${tag}${extra} style="border:1px solid #ccc;padding:4px 8px${right ? ";text-align:right" : ""}">${v}</${tag}>`;
	const head = ["#", t("product"), t("supplier_sku"), t("qty"), t("unit"), t("price"), t("sum")].map((h, i) => cell(esc(h), i === 3 || i >= 5, "th")).join("");
	const rows = po.items
		.map(
			(it, i) =>
				"<tr>" + cell(i + 1) + cell(esc(it.name) + (it.variant_label ? " — " + esc(it.variant_label) : "")) + cell(esc(it.supplier_sku || it.sku || "")) + cell(it.qty_unit, true) + cell(esc(it.unit || "")) +
				cell(money(it.price_unit), true) + cell(it.price_unit === null ? "—" : money(it.price_unit * it.qty_unit), true) + "</tr>"
		)
		.join("");
	const foot = "<tr>" + cell(`<b>${esc(t("total"))}</b>`, true, "td", ' colspan="6"') + cell(`<b>${money(po.total)} ${esc(po.currency || "")}</b>`, true) + "</tr>";
	return (
		`<h2 style="margin:0 0 8px">${esc(t("doc_title", { number: po.number }))}</h2>` +
		`<p>${esc(t("doc_date"))}: ${esc(new Date(po.date_sent || po.date_add).toLocaleDateString())}${po.expected_date ? "<br>" + esc(t("expected_date")) + ": " + esc(String(po.expected_date instanceof Date ? po.expected_date.toISOString() : po.expected_date).slice(0, 10)) : ""}<br>${esc(t("warehouse"))}: ${esc(po.warehouse || "")}</p>` +
		`<table style="border-collapse:collapse"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody><tfoot>${foot}</tfoot></table>` +
		(po.comment ? `<p>${esc(po.comment).replace(/\n/g, "<br>")}</p>` : "")
	);
}

/** Надіслати постачальнику email (адреса — з картки постачальника або вказана) і позначити "Надіслано" */
async function send(id, b, ctx, t) {
	const po = await get(id, ctx.idLang, { cost: true });
	const to = String(b.email || po.supplier_email || "").trim();
	if (!isEmail(to)) throw httpErr(400, "Validation failed", [{ field: "email", message: "invalid email" }]);
	await require("../../notifications/channels/email").send({ payload: { to, subject: t("doc_title", { number: po.number }), html: html(po, t) } });
	if (po.status === "draft") await setStatus(id, "sent", { version: po.version }, ctx);
	else await pool.query(`UPDATE ${T.po} SET date_sent = COALESCE(date_sent, NOW()) WHERE id = ?`, [id]);
	return { ok: true, to };
}

/* ─── З "Що дозамовити" ─── */

/** lines [{ id_product, id_variant, id_warehouse, qty, id_supplier, price, currency }] → чернетки замовлень (постачальник × склад × валюта) */
async function fromReorder(lines, ctx) {
	const clean = (Array.isArray(lines) ? lines : [])
		.map((l) => ({
			id_product: parseInt(l.id_product, 10),
			id_variant: parseInt(l.id_variant, 10) || 0,
			id_warehouse: parseInt(l.id_warehouse, 10),
			id_supplier: parseInt(l.id_supplier, 10) || null,
			qty: Number(l.qty),
			price: l.price === null || l.price === undefined || l.price === "" ? null : Number(l.price),
			currency: l.currency && /^[A-Z]{3}$/.test(l.currency) ? l.currency : null,
			supplier_sku: l.supplier_sku || null,
		}))
		.filter((l) => l.id_product > 0 && l.id_warehouse > 0 && l.qty > 0);
	if (!clean.length) throw httpErr(400, "Validation failed", [{ field: "lines", message: "nothing selected" }]);
	const groups = new Map();
	for (const l of clean) {
		const k = `${l.id_supplier || 0}:${l.id_warehouse}:${l.currency || ""}`;
		(groups.get(k) || groups.set(k, []).get(k)).push(l);
	}
	const created = [];
	for (const g of groups.values()) {
		const h = g[0];
		const r = await save(null, { header: { id_supplier: h.id_supplier, id_warehouse: h.id_warehouse, currency: h.currency, comment: ctx.comment || null }, items: g }, ctx);
		created.push(r.id);
	}
	return { created };
}

/** Відкриті замовлення товару (картка товару / "Що дозамовити") */
async function openFor(idProduct) {
	await ensureSchema();
	const [rows] = await pool.query(
		`SELECT po.id, po.number, po.status, po.expected_date, i.id_variant, i.qty - i.qty_received AS left_qty
		   FROM ${T.items} i JOIN ${T.po} po ON po.id = i.id_po
		  WHERE i.id_product = ? AND po.status IN ('sent','confirmed','partial') AND i.qty > i.qty_received ORDER BY po.expected_date IS NULL, po.expected_date`,
		[idProduct]
	);
	return rows.map((r) => ({ ...r, left_qty: Number(r.left_qty) }));
}

module.exports = { STATUSES, ensureSchema, variantLabels, assertAccess, list, get, save, setStatus, receive, finish, remove, send, html, fromReorder, openFor };
