"use strict";

/**
 * Рахунки обліку за групами номенклатури (Облік → Групи обліку номенклатури).
 *   Група задає рахунки запасів, собівартості й доходу для кожного плану рахунків. Її призначають товару або категорії:
 *   товар → головна категорія → батьківські категорії. Без групи діють рахунки за типом номенклатури товару
 *   (accounting_type), які дає план рахунків (registerDefaults — ядро і пакети країн), далі — рахунок у правилі проведення.
 *
 * Документи продажу і складу розкладають суми за рахунками (split) і передають правилам списком: рядок правила з полем
 * each ("order.cogs_by", "doc.by") повторюється для кожного елемента, елемент доступний у формулах як line.
 *
 *   <prefix>accounting_item_groups          — групи
 *   <prefix>accounting_item_groups_accounts — рахунки групи за планами: роль stock | cogs | revenue
 *   <prefix>accounting_item_groups_links    — призначення: product | category
 * Право accounting.charts.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	g: `\`${P}accounting_item_groups\``, a: `\`${P}accounting_item_groups_accounts\``, l: `\`${P}accounting_item_groups_links\``,
	acc: `\`${P}accounting_accounts\``, ch: `\`${P}accounting_charts\``, led: `\`${P}accounting_ledgers\``, p: `\`${P}products\``, c: `\`${P}products_categories\``,
};
const ROLES = ["stock", "cogs", "revenue"];
const { D } = money;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });

let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await require("./charts").ready();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.g} (
				id INT UNSIGNED NOT NULL AUTO_INCREMENT,
				name VARCHAR(191) NOT NULL,
				note VARCHAR(500) NULL,
				date_add DATETIME NOT NULL,
				date_edit DATETIME NOT NULL,
				PRIMARY KEY (id), UNIQUE KEY uq_name (name)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Групи обліку номенклатури'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.a} (
				id_group INT UNSIGNED NOT NULL,
				id_chart INT UNSIGNED NOT NULL,
				role VARCHAR(16) NOT NULL COMMENT 'stock, cogs, revenue',
				account VARCHAR(32) NOT NULL COMMENT 'код рахунку плану',
				PRIMARY KEY (id_group, id_chart, role)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Рахунки груп обліку номенклатури'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.l} (
				object_type ENUM('product','category') NOT NULL,
				id_object INT UNSIGNED NOT NULL,
				id_group INT UNSIGNED NOT NULL,
				PRIMARY KEY (object_type, id_object), KEY idx_group (id_group)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Призначення груп обліку товарам і категоріям'`);
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

/* ═══ Рахунки за типом номенклатури ═══ */
const DEFAULTS = new Map(); // код плану → { тип: { stock, cogs, revenue } }
const registerDefaults = (chartCode, byType) => DEFAULTS.set(chartCode, byType || {});

/* ═══ Рахунки за видом складу ═══ */
/**
 * Склади з чужими товарами: consigned — прийняті на комісію, custody — на відповідальному зберіганні, tolling — сировина
 * замовника. Вартість — поза балансом, без боргу постачальнику. Свої товари поза складом: consignee — у комісіонера,
 * processing — у переробника (на балансі, окремі рахунки).
 */
const FOREIGN = ["consigned", "custody", "tolling"];
const isForeign = (type) => FOREIGN.includes(type);
const WAREHOUSES = new Map([["generic_ifrs", { consignee: { stock: "1350" }, processing: { stock: "1360" }, consigned: { off: "9010" }, custody: { off: "9030" }, tolling: { off: "9040" } }]]); // код плану → { вид складу: { stock } | { off } }
const registerWarehouses = (chartCode, byType) => WAREHOUSES.set(chartCode, byType || {});
/** Рахунки складів організації: Map(id складу → { type, foreign, stock, off, supplier }) */
async function warehouseAccounts(idOrg, ids) {
	const list = [...new Set((ids || []).map(Number).filter(Boolean))];
	if (!list.length) return new Map();
	const [[led]] = await pool.query(`SELECT c.code FROM ${T.led} l JOIN ${T.ch} c ON c.id = l.id_chart WHERE l.id_organization = ? AND l.is_primary = 1 AND l.active = 1`, [Number(idOrg)]);
	const map = (led && WAREHOUSES.get(led.code)) || {};
	const [rows] = await pool.query(`SELECT id, type, id_supplier FROM \`${P}products_warehouses\` WHERE id IN (?)`, [list]);
	return new Map(rows.map((w) => [Number(w.id), { type: w.type, foreign: isForeign(w.type), stock: (map[w.type] && map[w.type].stock) || "", off: (map[w.type] && map[w.type].off) || "", supplier: Number(w.id_supplier) || null }]));
}

/* ═══ Розподіл сум ═══ */
/** Розподілити суму за вагами до 4 знаків; різниця округлення — на найбільшу вагу. Ваги нульові — порівну */
function allocate(total, weights) {
	const t = D(total || 0).round(4);
	if (!weights.length) return [];
	const w = weights.map((x) => D(x || 0).abs());
	const sum = w.reduce((a, x) => a.plus(x), D(0));
	const base = sum.sign() > 0 ? w : w.map(() => D(1));
	const div = sum.sign() > 0 ? sum : D(w.length);
	const out = base.map((x) => t.times(x).div(div, 12).round(4));
	const rest = t.minus(out.reduce((a, x) => a.plus(x), D(0)));
	let max = 0;
	base.forEach((x, i) => x.gt(base[max]) && (max = i));
	out[max] = out[max].plus(rest);
	return out.map((x) => x.toString());
}

/** Група товару: власна, інакше найближчої категорії вгору (parents: id → id_parent; цикл не зависає) */
function groupOf(product, links, parents) {
	const own = links.product.get(Number(product.id));
	if (own) return own;
	const seen = new Set();
	let c = Number(product.id_category_main) || 0;
	while (c && !seen.has(c)) {
		if (links.category.has(c)) return links.category.get(c);
		seen.add(c);
		c = Number(parents.get(c)) || 0;
	}
	return null;
}

/**
 * Згорнути рядки документа за рахунками: items [{ id_product, <поля сум> }] →
 * [{ type, acc_stock, acc_cogs, acc_revenue, <поля сум рядками> }]. Порожній рахунок — правило бере власний.
 */
async function split(idOrg, items, fields) {
	await ready();
	if (!items.length) return [];
	const [[led]] = await pool.query(`SELECT l.id_chart, c.code FROM ${T.led} l JOIN ${T.ch} c ON c.id = l.id_chart WHERE l.id_organization = ? AND l.is_primary = 1 AND l.active = 1`, [Number(idOrg)]);
	const ids = [...new Set(items.map((i) => Number(i.id_product)).filter(Boolean))];
	const [prods] = ids.length ? await pool.query(`SELECT id, id_category_main, accounting_type FROM ${T.p} WHERE id IN (?)`, [ids]) : [[]];
	const byId = new Map(prods.map((p) => [Number(p.id), p]));
	const links = { product: new Map(), category: new Map() };
	const [ls] = await pool.query(`SELECT object_type, id_object, id_group FROM ${T.l} WHERE object_type = 'category'${ids.length ? " OR (object_type = 'product' AND id_object IN (?))" : ""}`, ids.length ? [ids] : []);
	ls.forEach((l) => links[l.object_type].set(Number(l.id_object), Number(l.id_group)));
	const parents = new Map(links.category.size ? (await pool.query(`SELECT id, id_parent FROM ${T.c}`))[0].map((c) => [Number(c.id), Number(c.id_parent) || 0]) : []);
	const accs = new Map();
	if (led && ls.length) (await pool.query(`SELECT id_group, role, account FROM ${T.a} WHERE id_chart = ?`, [led.id_chart]))[0].forEach((a) => accs.set(`${a.id_group}:${a.role}`, String(a.account)));
	const def = (led && DEFAULTS.get(led.code)) || {};
	const out = new Map();
	for (const i of items) {
		const p = byId.get(Number(i.id_product));
		const type = (p && p.accounting_type) || i.type || "goods";
		const g = p ? groupOf(p, links, parents) : null;
		const acc = ROLES.map((r) => (g && accs.get(`${g}:${r}`)) || (def[type] && def[type][r]) || "");
		// Рахунок запасів, заданий складом (товари на комісії, матеріали в переробці), має перевагу
		if (i.acc) acc[0] = i.acc;
		const k = acc.join("|");
		if (!out.has(k)) out.set(k, { type, acc_stock: acc[0], acc_cogs: acc[1], acc_revenue: acc[2], ...Object.fromEntries(fields.map((f) => [f, D(0)])) });
		const x = out.get(k);
		for (const f of fields) x[f] = x[f].plus(i[f] || 0);
	}
	return [...out.values()].map((x) => ({ ...x, ...Object.fromEntries(fields.map((f) => [f, x[f].round(4).toString()])) })).sort((a, b) => (a.acc_stock + a.acc_revenue).localeCompare(b.acc_stock + b.acc_revenue));
}

/**
 * Розкласти підсумки документа за рахунками пропорційно вазі рядків: items [{ id_product, w }], totals { net: "100", … }.
 * Сума елементів точно дорівнює підсумку. Документ без товарних рядків — один елемент без рахунків.
 */
async function spread(idOrg, items, totals) {
	const keys = Object.keys(totals);
	if (keys.every((k) => D(totals[k] || 0).isZero())) return [];
	let rows = await split(idOrg, items, ["w"]);
	if (!rows.length) rows = [{ type: "", acc_stock: "", acc_cogs: "", acc_revenue: "", w: "1" }];
	const parts = Object.fromEntries(keys.map((k) => [k, allocate(totals[k], rows.map((r) => r.w))]));
	return rows.map(({ w, ...r }, i) => ({ ...r, ...Object.fromEntries(keys.map((k) => [k, parts[k][i]])) }));
}

/* ═══ Довідник ═══ */
async function list() {
	await ready();
	const [groups] = await pool.query(`SELECT * FROM ${T.g} ORDER BY name`);
	const [accounts] = await pool.query(`SELECT * FROM ${T.a}`);
	const [links] = await pool.query(
		`SELECT l.*, IF(l.object_type = 'product', (SELECT COALESCE(p.sku, '') FROM ${T.p} p WHERE p.id = l.id_object), '') AS sku,
		        IF(l.object_type = 'product', (SELECT d.name FROM \`${P}products_description\` d WHERE d.id_product = l.id_object ORDER BY d.id_lang LIMIT 1), (SELECT d.name FROM \`${P}products_categories_description\` d WHERE d.id_category = l.id_object ORDER BY d.id_lang LIMIT 1)) AS name
		   FROM ${T.l} l ORDER BY l.object_type, name LIMIT 20000`
	);
	return {
		rows: groups.map((g) => ({
			id: Number(g.id), name: g.name, note: g.note || "",
			accounts: accounts.filter((a) => Number(a.id_group) === Number(g.id)).map((a) => ({ id_chart: Number(a.id_chart), role: a.role, account: a.account })),
			links: links.filter((l) => Number(l.id_group) === Number(g.id)).map((l) => ({ type: l.object_type, id: Number(l.id_object), name: [l.sku, l.name].filter(Boolean).join(" · ") || `#${l.id_object}` })),
		})),
	};
}
/** Товари й категорії для призначення */
async function search(q, idLang) {
	const s = String(q || "").trim().slice(0, 64);
	if (s.length < 2) return { rows: [] };
	const like = `%${s.replace(/[%_\\]/g, "\\$&")}%`;
	const [cats] = await pool.query(`SELECT c.id, d.name FROM ${T.c} c JOIN \`${P}products_categories_description\` d ON d.id_category = c.id AND d.id_lang = ? WHERE c.deleted_at IS NULL AND d.name LIKE ? ORDER BY d.name LIMIT 15`, [idLang, like]);
	const [prods] = await pool.query(`SELECT p.id, p.sku, d.name FROM ${T.p} p JOIN \`${P}products_description\` d ON d.id_product = p.id AND d.id_lang = ? WHERE p.deleted_at IS NULL AND (d.name LIKE ? OR p.sku LIKE ?) ORDER BY d.name LIMIT 15`, [idLang, like, like]);
	return { rows: [...cats.map((c) => ({ type: "category", id: Number(c.id), name: c.name })), ...prods.map((p) => ({ type: "product", id: Number(p.id), name: [p.sku, p.name].filter(Boolean).join(" · ") }))] };
}
async function save(b) {
	await ready();
	const name = String(b.name || "").trim().slice(0, 191);
	if (!name) throw httpErr(400, "itemgroups.e.name");
	const accounts = [];
	for (const a of b.accounts || []) {
		const account = String(a.account || "").trim();
		if (!account || !ROLES.includes(a.role)) continue;
		// Проводять лише рахунки без субрахунків
		const [[x]] = await pool.query(`SELECT a.id, (SELECT COUNT(*) FROM ${T.acc} c WHERE c.id_parent = a.id) AS children FROM ${T.acc} a WHERE a.id_chart = ? AND a.code = ?`, [Number(a.id_chart), account]);
		if (!x || Number(x.children)) throw httpErr(400, "itemgroups.e.account", { account });
		accounts.push([Number(a.id_chart), a.role, account]);
	}
	const links = [...new Map((b.links || []).filter((l) => ["product", "category"].includes(l.type) && Number(l.id) > 0).map((l) => [`${l.type}:${Number(l.id)}`, [l.type, Number(l.id)]])).values()];
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		let id = Number(b.id) || 0;
		if (id) {
			const [r] = await conn.query(`UPDATE ${T.g} SET name = ?, note = ?, date_edit = NOW() WHERE id = ?`, [name, String(b.note || "").trim().slice(0, 500) || null, id]);
			if (!r.affectedRows) throw httpErr(404, "itemgroups.e.not_found");
		} else id = Number((await conn.query(`INSERT INTO ${T.g} (name, note, date_add, date_edit) VALUES (?, ?, NOW(), NOW())`, [name, String(b.note || "").trim().slice(0, 500) || null]))[0].insertId);
		await conn.query(`DELETE FROM ${T.a} WHERE id_group = ?`, [id]);
		if (accounts.length) await conn.query(`INSERT INTO ${T.a} (id_group, id_chart, role, account) VALUES ? ON DUPLICATE KEY UPDATE account = VALUES(account)`, [accounts.map((a) => [id, ...a])]);
		await conn.query(`DELETE FROM ${T.l} WHERE id_group = ?`, [id]);
		// Товар чи категорія — лише в одній групі: призначення переходить до збереженої
		if (links.length) await conn.query(`INSERT INTO ${T.l} (object_type, id_object, id_group) VALUES ? ON DUPLICATE KEY UPDATE id_group = VALUES(id_group)`, [links.map((l) => [...l, id])]);
		await conn.commit();
		return { id };
	} catch (e) {
		await conn.rollback().catch(() => {});
		if (e.code === "ER_DUP_ENTRY") throw httpErr(409, "itemgroups.e.duplicate");
		throw e;
	} finally {
		conn.release();
	}
}
async function remove(id) {
	await ready();
	const [r] = await pool.query(`DELETE FROM ${T.g} WHERE id = ?`, [Number(id)]);
	if (!r.affectedRows) throw httpErr(404, "itemgroups.e.not_found");
	await pool.query(`DELETE FROM ${T.a} WHERE id_group = ?`, [Number(id)]);
	await pool.query(`DELETE FROM ${T.l} WHERE id_group = ?`, [Number(id)]);
	return {};
}

module.exports = { ROLES, ready, registerDefaults, registerWarehouses, warehouseAccounts, FOREIGN, isForeign, allocate, groupOf, split, spread, list, search, save, remove };
