"use strict";

/**
 * Кроки закриття місяця "stock" (залишки, партії, від'ємні кількості) і "inventory" (собівартість запасів).
 *
 *   stock — кількісний контроль складів організації на останній день місяця:
 *     negative — від'ємний залишок товару на складі (облікова політика забороняє — помилка, інакше попередження)
 *     mismatch — поточний залишок не дорівнює сумі рухів
 *     batches  — кількість у партіях не дорівнює залишку товару, що ведеться партіями
 *     expired  — у партії з простроченим на кінець місяця терміном лишився товар
 *     drafts   — непроведені складські документи з датою до кінця місяця
 *     transit  — переміщення відвантажені, але не отримані
 *   inventory — вартісний контроль: черга оцінки і проведень обробляється до кінця, далі
 *     estimated — рухи місяця з приблизною ціною; zero — надходження без ціни
 *     звірка рахунків запасів книги з вартісною оцінкою складу (reconcile) за документами:
 *       timing    — документ проведено іншим місяцем, ніж рух (різниця зникає сама)
 *       unposted  — рух складу без проводки; manual — проводка на рахунок запасів без руху складу
 *       different — сума проводок документа не дорівнює оцінці його рухів
 *     коригування собівартості: копійки округлення проводок і вартість, яку оцінка списала через від'ємні залишки, —
 *     проводка на рахунок різниць собівартості (налаштування закриття account_stock_diff), префікс close:stock.
 *     Рухи до дати початку обліку (controllers/accounting/opening.js) — один документ "opening": вартість залишку на цю дату.
 *     Коригування накопичувальне: наступний місяць враховує вже проведені, повтор кроку сторнує свої проводки.
 *
 * Рахунки запасів — активні рахунки плану з виміром "товар". Чужі товари (комісія, зберігання, сировина замовника) — поза
 * балансом і в звірці участі не беруть. Переліки (details) рахуються заново на запит, у протоколі — лише кількості.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const t = (n) => `\`${P}${n}\``;
const { D } = money;
const LIMIT = 200;
const SOURCE = "stock_cost_diff";
// Джерело руху складу → джерело проводок
const SOURCES = { stock_document: "stock_doc", order: "order" };
const lastDay = (p) => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 0)).toISOString().slice(0, 10);
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : "");
const sum = (list, f) => list.reduce((a, x) => a.plus(f(x) || 0), D(0));
const NAME = "COALESCE(pd.name, p.sku, CONCAT('#', p.id))";
const names = (idLang, id = "x.id_product") => `JOIN ${t("products")} p ON p.id = ${id} LEFT JOIN ${t("products_description")} pd ON pd.id_product = p.id AND pd.id_lang = ${Number(idLang) || 1}`;

/** Склади організації: власні й без організації, якщо вона основна */
async function warehousesOf(idOrg) {
	const [[def]] = await pool.query(`SELECT id FROM ${t("organizations")} WHERE is_default = 1 LIMIT 1`);
	const own = def && Number(def.id) === Number(idOrg);
	const [rows] = await pool.query(`SELECT id, name, type FROM ${t("products_warehouses")} WHERE id_organization = ?${own ? " OR id_organization IS NULL" : ""}`, [Number(idOrg)]);
	return rows.map((w) => ({ id: Number(w.id), name: w.name, type: w.type }));
}

/* ═══ Крок "stock" ═══ */
/** Переліки проблем: { negative: [...], mismatch: [...], … } — до LIMIT рядків, n — усього */
async function stockIssues(l, period, idLang) {
	const date = lastDay(period);
	const wh = (await warehousesOf(l.id_organization)).map((w) => w.id);
	const empty = { n: 0, rows: [] };
	if (!wh.length) return { negative: empty, mismatch: empty, batches: empty, expired: empty, drafts: empty, transit: empty };
	const get = async (sql, params, map) => {
		const [rows] = await pool.query(`${sql} LIMIT ${LIMIT}`, params);
		const n = rows.length < LIMIT ? rows.length : Number((await pool.query(`SELECT COUNT(*) AS n FROM (${sql}) q`, params))[0][0].n);
		return { n, rows: rows.map(map) };
	};
	const item = (r) => ({ id_product: Number(r.id_product), sku: r.sku || "", name: r.name, warehouse: r.warehouse });
	const W = `JOIN ${t("products_warehouses")} w ON w.id = x.id_warehouse`;
	const negative = await get(
		`SELECT x.id_product, x.id_variant, p.sku, ${NAME} AS name, w.name AS warehouse, x.qty_after AS qty
		   FROM (SELECT MAX(m.id) AS id FROM ${t("products_stock_movements")} m WHERE m.field = 'on_hand' AND m.id_warehouse IN (?) AND m.date_add < DATE_ADD(?, INTERVAL 1 DAY) GROUP BY m.id_product, m.id_variant, m.id_warehouse) q
		   JOIN ${t("products_stock_movements")} x ON x.id = q.id ${W} ${names(idLang)} WHERE x.qty_after < 0 ORDER BY x.qty_after, x.id`,
		[wh, date],
		(r) => ({ ...item(r), qty: String(r.qty) })
	);
	const mismatch = await get(
		`SELECT x.id_product, x.id_variant, p.sku, ${NAME} AS name, w.name AS warehouse, x.on_hand AS qty, COALESCE(q.qty, 0) AS expected
		   FROM ${t("products_stock")} x LEFT JOIN (SELECT id_product, id_variant, id_warehouse, SUM(qty) AS qty FROM ${t("products_stock_movements")} WHERE field = 'on_hand' AND id_warehouse IN (?) GROUP BY id_product, id_variant, id_warehouse) q
		     ON q.id_product = x.id_product AND q.id_variant = x.id_variant AND q.id_warehouse = x.id_warehouse ${W} ${names(idLang)}
		  WHERE x.id_warehouse IN (?) AND x.on_hand <> COALESCE(q.qty, 0) ORDER BY x.id`,
		[wh, wh],
		(r) => ({ ...item(r), qty: String(r.qty), expected: String(r.expected) })
	);
	const batches = await get(
		`SELECT x.id_product, x.id_variant, p.sku, ${NAME} AS name, w.name AS warehouse, x.qty, COALESCE(s.on_hand, 0) AS expected
		   FROM (SELECT id_product, id_variant, id_warehouse, SUM(qty) AS qty, MIN(qty) AS low FROM ${t("products_stock_batches")} WHERE id_warehouse IN (?) GROUP BY id_product, id_variant, id_warehouse) x
		   LEFT JOIN ${t("products_stock")} s ON s.id_product = x.id_product AND s.id_variant = x.id_variant AND s.id_warehouse = x.id_warehouse ${W} ${names(idLang)}
		  WHERE (x.qty <> 0 OR x.low < 0) AND (x.low < 0 OR x.qty <> COALESCE(s.on_hand, 0)) ORDER BY x.id_product, x.id_variant, x.id_warehouse`,
		[wh],
		(r) => ({ ...item(r), qty: String(r.qty), expected: String(r.expected) })
	);
	const expired = await get(
		`SELECT x.id_product, x.id_variant, p.sku, ${NAME} AS name, w.name AS warehouse, x.qty, x.batch_no, DATE_FORMAT(x.expiry_date, '%Y-%m-%d') AS d
		   FROM ${t("products_stock_batches")} x ${W} ${names(idLang)} WHERE x.id_warehouse IN (?) AND x.qty > 0 AND x.expiry_date <= ? ORDER BY x.expiry_date, x.id`,
		[wh, date],
		(r) => ({ ...item(r), qty: String(r.qty), ref: r.batch_no, date: r.d })
	);
	const doc = (r) => ({ id_document: Number(r.id), ref: r.number, date: r.d, warehouse: r.warehouse, type: r.type });
	const docs = (status) =>
		get(
			`SELECT x.id, x.number, x.type, DATE_FORMAT(x.date_document, '%Y-%m-%d') AS d, w.name AS warehouse FROM ${t("products_stock_documents")} x ${W} WHERE x.id_warehouse IN (?) AND x.status = ? AND x.date_document <= ? ORDER BY x.date_document, x.id`,
			[wh, status, date],
			doc
		);
	return { negative, mismatch, batches, expired, drafts: await docs("draft"), transit: await docs("in_transit") };
}
/** Результат кроку за переліками; forbid — політика забороняє від'ємні залишки */
function stockResult(issues, forbid) {
	const vars = Object.fromEntries(Object.entries(issues).map(([k, v]) => [k, v.n]));
	if (!Object.values(vars).some(Boolean)) return { status: "ok", message: "closing.msg.stock_ok" };
	return { status: forbid && vars.negative ? "error" : "warn", message: forbid && vars.negative ? "closing.msg.stock_negative" : "closing.msg.stock_issues", vars, details: true };
}
async function stockStep(req, l, period) {
	const pol = await require("./policies").at(l.id_organization, lastDay(period));
	return stockResult(await stockIssues(l, period, 1), pol.settings.inventory.negative === "forbid");
}

/* ═══ Крок "inventory" ═══ */
/** Оцінити всі товари з черги; товари з помилками лишаються */
async function flushValuation() {
	const inv = require("./inventory");
	for (let i = 0; i < 200; i++) {
		const q = await inv.queueInfo();
		if (!q.pending) return q.failed;
		const r = await inv.processQueue(200);
		if (r.busy) await new Promise((ok) => setTimeout(ok, 1500));
	}
	throw Object.assign(new Error("closing.e.inventory_busy"), { status: 409 });
}

/**
 * Звірка книги з оцінкою складу. Чистий розрахунок.
 *   docs   — [{ key, value, value_all, ledger, ledger_all, lines, adjust }]: оцінка рухів документа і сума його проводок на рахунках
 *            запасів на кінець місяця та за весь час; lines — кількість проводок; adjust — власні проводки коригування
 *   stores — [{ id, moved, value }]: сума оцінених рухів складу і вартість залишку на кінець місяця
 * Повертає { causes: { timing, unposted, manual, different }, rounding, revalued, posted, adjust, value, ledger, diff }.
 */
function reconcile(docs, stores, dp = 2) {
	const causes = { timing: [], unposted: [], manual: [], different: [] };
	let rounding = D(0);
	let posted = D(0);
	for (const d of docs) {
		if (d.adjust) {
			posted = posted.plus(d.ledger);
			continue;
		}
		const diff = D(d.ledger).minus(d.value);
		if (diff.isZero()) continue;
		// Кожна проводка округлена до копійок: різниця до половини копійки на рядок (і на рядок оцінки) — округлення
		const limit = D(1).div(10 ** dp, dp).times(Math.max(1, Number(d.lines) || 0)).div(2, dp + 2).plus(D(1).div(10 ** dp, dp).div(2, dp + 2));
		const diffAll = D(d.ledger_all).minus(d.value_all).abs();
		if (diff.abs().lte(limit)) rounding = rounding.plus(diff);
		else if (diffAll.lte(limit)) causes.timing.push({ ...d, diff: diff.toString() });
		else if (!Number(d.lines)) causes.unposted.push({ ...d, diff: diff.toString() });
		else if (D(d.value_all).isZero() && !d.moves) causes.manual.push({ ...d, diff: diff.toString() });
		else causes.different.push({ ...d, diff: diff.toString() });
	}
	const value = sum(stores, (s) => s.value);
	const ledger = sum(docs, (d) => d.ledger);
	// Вартість, яку оцінка зняла або додала понад суми рухів (від'ємні залишки, обнулення)
	const revalued = sum(stores, (s) => D(s.moved).minus(s.value));
	return { causes, rounding, revalued, posted, adjust: rounding.plus(revalued).plus(posted).neg().round(dp), value, ledger, diff: ledger.minus(value) };
}

/** Проводки коригування: сума складу = −(знята оцінкою вартість + уже проведене); округлення — на найбільший склад */
function adjustLines(stores, rounding, posted, accounts, account, dp = 2) {
	if (!accounts.length) return [];
	const byWh = (id) => accounts.filter((a) => a.id_warehouse === id).sort((a, b) => D(b.amount).abs().minus(D(a.amount).abs()).sign())[0];
	const main = [...accounts].sort((a, b) => D(b.amount).abs().minus(D(a.amount).abs()).sign())[0];
	const sums = new Map();
	const add = (a, v) => {
		const k = `${a.code}:${a.id_warehouse || 0}`;
		if (!sums.has(k)) sums.set(k, { code: a.code, id_warehouse: a.id_warehouse || 0, tracked: a.tracked, sum: D(0) });
		sums.get(k).sum = sums.get(k).sum.plus(v);
	};
	for (const s of stores) add(byWh(s.id) || main, D(s.moved).minus(s.value).neg());
	for (const p of posted) add(p, D(p.amount).neg());
	add(main, D(rounding).neg());
	const lines = [...sums.values()].map((x) => ({ ...x, sum: x.sum, amount: x.sum.round(dp) }));
	// Копійки окремих округлень — на основний рахунок, щоб разом вийшла точна сума
	const rest = lines.reduce((a, x) => a.plus(x.sum), D(0)).round(dp).minus(lines.reduce((a, x) => a.plus(x.amount), D(0)));
	const m = lines.find((x) => x.code === main.code && x.id_warehouse === (main.id_warehouse || 0));
	m.amount = m.amount.plus(rest);
	return lines
		.filter((x) => !x.amount.isZero())
		.map((x) => {
			const dims = x.tracked && x.id_warehouse ? { warehouse: x.id_warehouse } : {};
			return x.amount.sign() > 0 ? { dt: x.code, ct: account, amount: x.amount.toString(), dt_dims: dims } : { dt: account, ct: x.code, amount: x.amount.neg().toString(), ct_dims: dims };
		});
}

/** Дані звірки книги за місяць */
async function costData(l, period) {
	const { isForeign } = require("./item-groups");
	const date = lastDay(period);
	const stores = (await warehousesOf(l.id_organization)).filter((w) => !isForeign(w.type));
	const wh = stores.map((w) => w.id);
	const [accs] = await pool.query(
		`SELECT a.id, a.code, MAX(IF(dt.code = 'warehouse', d.slot, NULL)) AS slot FROM ${t("accounting_accounts")} a JOIN ${t("accounting_accounts_dimensions")} d ON d.id_account = a.id JOIN ${t("accounting_dimension_types")} dt ON dt.id = d.id_type
		  WHERE a.id_chart = ? AND a.type = 'asset' GROUP BY a.id, a.code HAVING MAX(dt.code = 'product') = 1`,
		[l.id_chart]
	);
	if (!wh.length || !accs.length) return null;
	const ids = accs.map((a) => a.id);
	const byId = new Map(accs.map((a) => [Number(a.id), { code: String(a.code), slot: Number(a.slot) || 0 }]));
	const [last] = await pool.query(
		`SELECT v.id_warehouse, SUM(v.value_after) AS value FROM (SELECT MAX(id_movement) AS id FROM ${t("inventory_valuation")} WHERE id_warehouse IN (?) AND date_move < DATE_ADD(?, INTERVAL 1 DAY) GROUP BY id_product, id_variant, id_warehouse) q
		   JOIN ${t("inventory_valuation")} v ON v.id_movement = q.id GROUP BY v.id_warehouse`,
		[wh, date]
	);
	const [moved] = await pool.query(`SELECT id_warehouse, SUM(amount) AS a FROM ${t("inventory_valuation")} WHERE id_warehouse IN (?) AND date_move >= ? AND date_move < DATE_ADD(?, INTERVAL 1 DAY) GROUP BY id_warehouse`, [wh, start, date]);
	// Початкові залишки: вартість складів напередодні початку обліку проти проводок документа залишків
	const op = await require("./opening").postedOf(l.id);
	const start = op ? op.date_start : "1000-01-01";
	const opened = new Map();
	if (op) {
		const [rows] = await pool.query(
			`SELECT v.id_warehouse, SUM(v.value_after) AS value FROM (SELECT MAX(id_movement) AS id FROM ${t("inventory_valuation")} WHERE id_warehouse IN (?) AND date_move < ? GROUP BY id_product, id_variant, id_warehouse) q
			   JOIN ${t("inventory_valuation")} v ON v.id_movement = q.id GROUP BY v.id_warehouse`,
			[wh, start]
		);
		rows.forEach((r) => opened.set(Number(r.id_warehouse), r.value));
	}
	const val = new Map(last.map((r) => [Number(r.id_warehouse), r.value]));
	const mv = new Map(moved.map((r) => [Number(r.id_warehouse), r.a]));
	const [vs] = await pool.query(
		`SELECT COALESCE(ref_type, '') AS ref_type, COALESCE(ref_id, 0) AS ref_id, COUNT(*) AS n, SUM(amount) AS a_all, SUM(IF(date_move < DATE_ADD(?, INTERVAL 1 DAY), amount, 0)) AS a FROM ${t("inventory_valuation")} WHERE id_warehouse IN (?) AND date_move >= ? GROUP BY ref_type, ref_id`,
		[date, wh, start]
	);
	const side = (col, sign, slots) => `SELECT j.source_type, j.source_id, j.id AS id_journal, j.number, j.reversal_of, e.date_op, e.${col} AS id_account, ${slots} AS wh, ${sign}e.amount AS amount FROM ${t("accounting_entries")} e JOIN ${t("accounting_journal")} j ON j.id = e.id_journal WHERE e.id_ledger = ? AND e.${col} IN (?)`;
	// Склад проводки — вимір рахунку у своєму слоті
	const slotSql = (pfx, col) => `CASE e.${col} ${accs.filter((a) => Number(a.slot)).map((a) => `WHEN ${Number(a.id)} THEN e.${pfx}${Number(a.slot)}`).join(" ") || "WHEN 0 THEN 0"} ELSE 0 END`;
	const union = `${side("account_dt", "", slotSql("dt", "account_dt"))} UNION ALL ${side("account_ct", "-", slotSql("ct", "account_ct"))}`;
	const up = [l.id, ids, l.id, ids];
	const [es] = await pool.query(
		`SELECT COALESCE(x.source_type, '') AS source_type, IF(x.source_type IS NULL OR x.source_type = 'manual', COALESCE(x.reversal_of, x.id_journal), x.source_id) AS source_id, MIN(x.number) AS number,
		        SUM(x.date_op <= ?) AS n, SUM(x.amount) AS a_all, SUM(IF(x.date_op <= ?, x.amount, 0)) AS a FROM (${union}) x GROUP BY 1, 2`,
		[date, date, ...up]
	);
	const [bal] = await pool.query(`SELECT x.id_account, COALESCE(x.wh, 0) AS wh, x.source_type = ? AS own, SUM(x.amount) AS a FROM (${union}) x WHERE x.date_op <= ? GROUP BY x.id_account, COALESCE(x.wh, 0), own`, [SOURCE, ...up, date]);
	// Додаткові витрати проводяться своїм джерелом, а в оцінці входять у надходження
	const lcIds = es.filter((e) => e.source_type === "landed_cost").map((e) => Number(e.source_id));
	const [lcs] = lcIds.length ? await pool.query(`SELECT id, id_document FROM ${t("inventory_landed_costs")} WHERE id IN (?)`, [lcIds]) : [[]];
	const lcDoc = new Map(lcs.map((r) => [Number(r.id), Number(r.id_document)]));
	const docs = new Map();
	const at = (type, id) => {
		const k = `${type}:${id}`;
		if (!docs.has(k)) docs.set(k, { key: k, type, id: Number(id) || 0, number: "", value: D(0), value_all: D(0), ledger: D(0), ledger_all: D(0), lines: 0, moves: 0, adjust: type === SOURCE });
		return docs.get(k);
	};
	if (op) {
		const d = at("opening", op.id);
		const total = sum([...opened.values()], (v) => v);
		((d.value = total), (d.value_all = total), (d.moves = opened.size));
	}
	for (const v of vs) {
		const d = at(SOURCES[v.ref_type] || `move_${v.ref_type || "other"}`, SOURCES[v.ref_type] ? v.ref_id : 0);
		((d.value = d.value.plus(v.a || 0)), (d.value_all = d.value_all.plus(v.a_all || 0)), (d.moves += Number(v.n)));
	}
	for (const e of es) {
		const receipt = e.source_type === "landed_cost" && lcDoc.get(Number(e.source_id));
		const d = receipt ? at("stock_doc", receipt) : at(e.source_type || "manual", e.source_id || 0);
		((d.ledger = d.ledger.plus(e.a || 0)), (d.ledger_all = d.ledger_all.plus(e.a_all || 0)), (d.lines += Number(e.n) || 0), (d.number = d.number || e.number || ""));
	}
	const accounts = new Map();
	const posted = [];
	for (const b of bal) {
		const a = byId.get(Number(b.id_account));
		const x = { code: a.code, id_warehouse: a.slot ? Number(b.wh) || 0 : 0, tracked: !!a.slot, amount: String(b.a || 0) };
		if (Number(b.own)) posted.push(x);
		const k = `${x.code}:${x.id_warehouse}`;
		if (accounts.has(k)) accounts.get(k).amount = D(accounts.get(k).amount).plus(x.amount).toString();
		else accounts.set(k, { ...x });
	}
	return {
		date,
		docs: [...docs.values()].map((d) => ({ ...d, value: d.value.toString(), value_all: d.value_all.toString(), ledger: d.ledger.toString(), ledger_all: d.ledger_all.toString() })),
		stores: stores.map((w) => ({ id: w.id, name: w.name, value: String(val.get(w.id) || 0), moved: D(opened.get(w.id) || 0).plus(mv.get(w.id) || 0).toString() })),
		accounts: [...accounts.values()],
		posted,
	};
}

/** Рухи місяця з приблизною ціною і надходження без ціни */
async function priceIssues(l, period, idLang) {
	const { FOREIGN } = require("./item-groups");
	const wh = (await warehousesOf(l.id_organization)).filter((w) => !FOREIGN.includes(w.type)).map((w) => w.id);
	const empty = { n: 0, rows: [] };
	if (!wh.length) return { estimated: empty, zero: empty };
	const get = async (cond) => {
		const from = `FROM ${t("inventory_valuation")} x WHERE x.id_warehouse IN (?) AND x.date_move >= ? AND x.date_move < DATE_ADD(?, INTERVAL 1 DAY) AND ${cond}`;
		const params = [wh, period + "-01", lastDay(period)];
		const [[c]] = await pool.query(`SELECT COUNT(*) AS n ${from}`, params);
		if (!Number(c.n)) return empty;
		const [rows] = await pool.query(
			`SELECT x.id_product, p.sku, ${NAME} AS name, w.name AS warehouse, x.qty, x.amount, x.type, x.date_move, COALESCE(d.number, o.reference, '') AS ref
			   FROM (SELECT x.* ${from} ORDER BY x.date_move, x.id_movement LIMIT ${LIMIT}) x JOIN ${t("products_warehouses")} w ON w.id = x.id_warehouse ${names(idLang)}
			   LEFT JOIN ${t("products_stock_documents")} d ON x.ref_type = 'stock_document' AND d.id = x.ref_id LEFT JOIN ${t("orders")} o ON x.ref_type = 'order' AND o.id = x.ref_id`,
			params
		);
		return { n: Number(c.n), rows: rows.map((r) => ({ id_product: Number(r.id_product), sku: r.sku || "", name: r.name, warehouse: r.warehouse, qty: String(r.qty), amount: String(r.amount), type: r.type, date: ymd(r.date_move), ref: r.ref })) };
	};
	return { estimated: await get("x.estimated = 1"), zero: await get("x.type IN ('receipt', 'processing_in') AND x.qty > 0 AND x.amount = 0") };
}

async function costStep(req, l, period, { postChunks, reverse, account }) {
	if (!l.is_primary) return { status: "skipped", message: "closing.msg.not_primary" };
	const failed = await flushValuation();
	if (failed) return { status: "error", message: "closing.msg.inventory_failed", vars: { n: failed } };
	await reverse(`close:stock:${l.id}:${period}`);
	const data = await costData(l, period);
	if (!data || (!data.accounts.length && !data.docs.length)) return { status: "skipped", message: "closing.msg.inventory_none" };
	const dp = money.decimalsOf(l.currency);
	const r = reconcile(data.docs, data.stores, dp);
	const prices = await priceIssues(l, period, 1);
	const vars = {
		value: r.value.toFixed(dp), ledger: r.ledger.plus(r.adjust).toFixed(dp), adjust: r.adjust.toFixed(dp), diff: r.diff.plus(r.adjust).toFixed(dp),
		estimated: prices.estimated.n, zero: prices.zero.n, unposted: r.causes.unposted.length, manual: r.causes.manual.length, different: r.causes.different.length, timing: r.causes.timing.length,
	};
	const lines = account ? adjustLines(data.stores, r.rounding.toString(), data.posted, data.accounts, account, dp) : [];
	if (lines.length) await postChunks({ source_type: SOURCE, source_id: Number(period.replace("-", "")), base: `close:stock:${l.id}:${period}`, op_type: SOURCE, description: `Inventory cost adjustment ${period}` }, lines);
	if (!account && !r.adjust.isZero()) return { status: "warn", message: "closing.msg.inventory_account", vars: { ...vars, ledger: r.ledger.toFixed(dp), diff: r.diff.toFixed(dp) }, details: true };
	const bad = vars.estimated || vars.zero || vars.unposted || vars.manual || vars.different;
	return bad || vars.timing ? { status: bad ? "warn" : "ok", message: "closing.msg.inventory_issues", vars, details: true } : { status: "ok", message: "closing.msg.inventory_ok", vars };
}

/* ═══ Переліки для сторінки ═══ */
/** Номери документів звірки */
async function named(rows) {
	const top = [...rows].sort((a, b) => D(b.diff).abs().minus(D(a.diff).abs()).sign()).slice(0, LIMIT);
	const of = (type) => top.filter((x) => x.type === type).map((x) => x.id);
	const [ds] = of("stock_doc").length ? await pool.query(`SELECT id, number, DATE_FORMAT(date_document, '%Y-%m-%d') AS d FROM ${t("products_stock_documents")} WHERE id IN (?)`, [of("stock_doc")]) : [[]];
	const [os] = of("order").length ? await pool.query(`SELECT id, reference AS number, DATE_FORMAT(COALESCE(date_order, date_add), '%Y-%m-%d') AS d FROM ${t("orders")} WHERE id IN (?)`, [of("order")]) : [[]];
	const by = new Map([...ds.map((x) => [`stock_doc:${x.id}`, x]), ...os.map((x) => [`order:${x.id}`, x])]);
	return top.map((x) => {
		const d = by.get(x.key);
		return { source: x.type, id: x.id, ref: (d && d.number) || x.number || (x.id ? `#${x.id}` : ""), date: (d && d.d) || "", value: D(x.value).toFixed(2), ledger: D(x.ledger).toFixed(2), diff: D(x.diff).toFixed(2) };
	});
}
/** Переліки кроку "stock" або "inventory": { sections: [{ code, n, rows }] } */
async function details(l, period, code, idLang) {
	const list = (o) => Object.entries(o).filter(([, v]) => v.n).map(([k, v]) => ({ code: k, ...v }));
	if (code === "stock") return { sections: list(await stockIssues(l, period, idLang)) };
	const data = await costData(l, period);
	const prices = await priceIssues(l, period, idLang);
	if (!data) return { sections: list(prices) };
	const r = reconcile(data.docs, data.stores, money.decimalsOf(l.currency));
	const causes = {};
	for (const [k, rows] of Object.entries(r.causes)) causes[k] = { n: rows.length, rows: await named(rows) };
	return { sections: [...list(causes), ...list(prices)] };
}

module.exports = { SOURCE, warehousesOf, flushValuation, stockIssues, stockResult, stockStep, reconcile, adjustLines, costData, priceIssues, costStep, details };
