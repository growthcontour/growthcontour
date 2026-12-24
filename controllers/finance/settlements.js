"use strict";

/**
 * Взаєморозрахунки (етап F5 обліку): хто кому скільки винен.
 *
 * Регістр <prefix>settlements — рух боргу: організація × контрагент (клієнт / постачальник) × договір × валюта.
 * Знак суми: "+" — борг контрагента перед нами збільшився (ми відвантажили йому, ми заплатили йому),
 *            "−" — зменшився (він заплатив нам, ми отримали від нього товар, повернення).
 * Сальдо > 0 — нам винні (дебіторка), < 0 — винні ми (кредиторка або аванс клієнта).
 *
 * Джерела (запис на кожне джерело; ключ source + source_ref не дає задвоїти; зникло джерело — запис видаляється):
 *   order        — замовлення: сума до сплати; коли — налаштування accrual_on: "shipped" (за відвантаженням, дата —
 *                  перший статус з позначкою "відвантажено"; так правильно для обліку) або "created" (одразу);
 *                  скасоване / видалене — без боргу. Платник — організація-покупець, якщо є, інакше покупець.
 *   order_refund — повернення по замовленню (−).
 *   money        — операції з грошима з контрагентом: надходження від клієнта (−), видача клієнту (+),
 *                  оплата постачальнику (+), надходження від постачальника (−). Оплати замовлення — на платника замовлення.
 *   stock        — проведене надходження товару від постачальника (− сума за собівартістю рядків); організація — склад.
 *   manual       — коригування, взаємозалік, списання безнадійного боргу, претензії і штрафи (з причиною, хто вніс);
 *                  усе, крім коригувань, проводиться в обліку (settlements-postings.js).
 * Строк оплати (due_date) = дата документа + відстрочка договору (договір замовлення / основний договір контрагента).
 *
 * Погашення — FIFO (allocate): оплати закривають найстаріші борги; що лишилось — за строками (aging), переплата — аванс.
 * Акт звірки (act) — сальдо на початок, рух за період, сальдо на кінець.
 * Кредитний ліміт (credit) — з договору; перевірка при створенні замовлення: off / warn / block (налаштування).
 * Нагадування (daily) — відповідальному (договір → менеджер клієнта) про прострочений борг на днях reminder_days.
 *
 * Право finance.settlements: view — звіти й акт; add — коригування, взаємозалік; edit — налаштування, перебудова.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const i18n = require("../../config/i18n/i18n");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { s: `\`${P}settlements\``, set: `\`${P}finance_settings\``, org: `\`${P}organizations\``, c: `\`${P}contracts\`` };
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const LOCALE = process.env.APP_LOCALE || "uk";
const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
const PARTY_TYPES = ["client", "supplier"];
// Підстави списання боргу: позовна давність, ліквідація / банкрутство, неможливість стягнення, прощення за угодою, інше
const WRITEOFF_BASES = ["limitation", "liquidation", "uncollectible", "forgiven", "other"];
const KINDS = ["sale", "return", "receipt", "refund", "purchase", "supplier_payment", "supplier_receipt", "adjustment", "offset", "opening", "writeoff", "claim", "commission"];
const BUCKETS = [
	{ key: "d30", from: 1, to: 30 },
	{ key: "d60", from: 31, to: 60 },
	{ key: "d90", from: 61, to: 90 },
	{ key: "d90p", from: 91, to: Infinity },
];

/* ═══ Право ═══ */
const PAGE = "finance.settlements";
const PAGE_NAMES = { en: "Settlements", uk: "Взаєморозрахунки", de: "Saldenabgleich", es: "Saldos con terceros", fr: "Comptes de tiers", it: "Partite aperte", pl: "Rozrachunki", nl: "Openstaande posten", pt: "Contas correntes", ja: "取引先残高", ko: "거래처 정산", zh: "往来结算" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./money").ready();
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'finance'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 4)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

/* ═══ Налаштування ═══ */
const DEFAULTS = { accrual_on: "shipped", credit_check: "warn", tax_check: "warn", tax_check_days: 90, reminder_days: [1, 7, 14, 30] };
const checkDays = (v, d) => (v === null || v === undefined || v === "" || !Number.isInteger(Number(v)) ? d : Math.max(0, Math.min(730, Number(v))));
let settingsCache = null;
async function getSettings() {
	if (settingsCache && Date.now() - settingsCache.at < 60000) return settingsCache.v;
	const [[r]] = await pool.query(`SELECT value FROM ${T.set} WHERE setting_key = 'settlements'`).catch(() => [[null]]);
	let v = {};
	try {
		v = r ? (typeof r.value === "string" ? JSON.parse(r.value) : r.value) || {} : {};
	} catch (e) {}
	const out = {
		accrual_on: ["shipped", "created"].includes(v.accrual_on) ? v.accrual_on : DEFAULTS.accrual_on,
		credit_check: ["off", "warn", "block"].includes(v.credit_check) ? v.credit_check : DEFAULTS.credit_check,
		tax_check: ["off", "warn", "block"].includes(v.tax_check) ? v.tax_check : DEFAULTS.tax_check,
		tax_check_days: checkDays(v.tax_check_days, DEFAULTS.tax_check_days),
		reminder_days: Array.isArray(v.reminder_days) ? v.reminder_days.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n <= 365).slice(0, 10) : DEFAULTS.reminder_days,
	};
	settingsCache = { at: Date.now(), v: out };
	return out;
}
async function saveSettings(b, idUser) {
	const prev = await getSettings();
	const v = {
		accrual_on: ["shipped", "created"].includes(b.accrual_on) ? b.accrual_on : prev.accrual_on,
		credit_check: ["off", "warn", "block"].includes(b.credit_check) ? b.credit_check : prev.credit_check,
		tax_check: ["off", "warn", "block"].includes(b.tax_check) ? b.tax_check : prev.tax_check,
		tax_check_days: checkDays(b.tax_check_days, prev.tax_check_days),
		reminder_days: [...new Set((Array.isArray(b.reminder_days) ? b.reminder_days : prev.reminder_days).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n <= 365))].sort((a, c) => a - c).slice(0, 10),
	};
	await pool.query(`INSERT INTO ${T.set} (setting_key, value, id_user, date_edit) VALUES ('settlements', ?, ?, NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value), id_user = VALUES(id_user), date_edit = NOW()`, [JSON.stringify(v), idUser || null]);
	settingsCache = null;
	// Змінився момент виникнення боргу — перебудувати замовлення у фоні
	if (v.accrual_on !== prev.accrual_on) rebuild({ only: "orders" }).catch((e) => logging.error("[settlements rebuild]", e));
	return v;
}

/* ═══ Запис джерела ═══ */
const ymd = (v) => (v ? String(v).slice(0, 10) : null);
const addDays = (d, n) => {
	if (!isDate(d)) return null;
	const t = new Date(d + "T00:00:00Z");
	t.setUTCDate(t.getUTCDate() + (Number(n) || 0));
	return t.toISOString().slice(0, 10);
};

/**
 * Привести записи джерела у відповідність: want — Map(source_ref → рядок) для source; prefix — які source_ref
 * належать цьому джерелу (видаляються ті, яких більше немає).
 */
async function apply(conn, source, prefix, want) {
	const [have] = await conn.query(`SELECT id, source_ref, id_organization, party_type, id_party, id_contract, currency, amount, kind, doc_date, due_date, document, description FROM ${T.s} WHERE source = ? AND source_ref LIKE ?`, [
		source,
		prefix.replace(/[%_\\]/g, "\\$&") + "%",
	]);
	const byRef = new Map(have.map((h) => [h.source_ref, h]));
	for (const [ref, w] of want) {
		const h = byRef.get(ref);
		byRef.delete(ref);
		const row = { ...w, amount: money.D(w.amount).toFixed(4) };
		if (!h) {
			await conn.query(`INSERT INTO ${T.s} SET ?, source = ?, source_ref = ?, date_add = NOW(), date_edit = NOW()`, [row, source, ref]);
			continue;
		}
		const changed = Object.keys(row).some((k) => {
			if (k === "amount") return !money.D(h.amount).eq(row.amount);
			if (k === "doc_date" || k === "due_date") return ymd(h[k]) !== ymd(row[k]);
			if (!(k in h)) return false;
			return String(h[k] ?? "") !== String(row[k] ?? "");
		});
		if (changed) await conn.query(`UPDATE ${T.s} SET ?, date_edit = NOW() WHERE id = ?`, [row, h.id]);
	}
	if (byRef.size) await conn.query(`DELETE FROM ${T.s} WHERE id IN (?)`, [[...byRef.values()].map((h) => h.id)]);
}

/** Відстрочка: договір → основний договір контрагента відповідного виду; днів (0 — у день документа) */
async function paymentDays(conn, idContract, fallback) {
	if (idContract) {
		const [[c]] = await conn.query(`SELECT payment_terms, payment_days FROM ${T.c} WHERE id = ?`, [idContract]);
		if (c) return c.payment_terms === "prepay" ? 0 : Number(c.payment_days) || 0;
	}
	if (fallback) {
		const [[c]] = await conn.query(
			`SELECT id, payment_terms, payment_days FROM ${T.c} WHERE id_organization = ? AND ${fallback.type === "client" ? "id_client" : "id_supplier"} = ? AND kind = ? AND currency = ? AND status = 'active' AND is_default = 1 LIMIT 1`,
			[fallback.org, fallback.id, fallback.type === "client" ? "sale" : "purchase", fallback.currency]
		);
		if (c) return { id: c.id, days: c.payment_terms === "prepay" ? 0 : Number(c.payment_days) || 0 };
	}
	return 0;
}

/** Замовлення: борг за замовленням, повернення, оплати й повернення грошей по ньому */
async function syncOrder(conn, orderId) {
	const s = await getSettings();
	const [[o]] = await conn.query(
		`SELECT o.id, o.id_organization, o.id_client, o.id_client_org, o.id_contract, o.reference, o.total, o.currency_iso, o.is_canceled, o.is_shipped, o.deleted_at,
		        DATE(COALESCE(o.date_order, o.date_add)) AS d_order,
		        (SELECT DATE(MIN(h.date_add)) FROM \`${P}orders_status_history\` h JOIN \`${P}orders_status\` st ON st.id = h.id_status WHERE h.id_order = o.id AND st.shipped = 1) AS d_shipped
		   FROM \`${P}orders\` o WHERE o.id = ?`,
		[orderId]
	);
	const want = new Map();
	const wantRefunds = new Map();
	const payer = o ? o.id_client_org || o.id_client : null;
	if (o && payer && o.id_organization && !o.deleted_at && !Number(o.is_canceled)) {
		const accrue = s.accrual_on === "created" || Number(o.is_shipped);
		const base = { id_organization: o.id_organization, party_type: "client", id_party: payer, id_contract: o.id_contract || null, currency: String(o.currency_iso).toUpperCase(), entity: "order", id_entity: o.id, document: o.reference };
		const days = await paymentDays(conn, o.id_contract);
		if (accrue && Number(o.total) > 0) {
			const d = ymd(s.accrual_on === "shipped" ? o.d_shipped || o.d_order : o.d_order);
			want.set(`${o.id}`, { ...base, amount: o.total, kind: "sale", doc_date: d, due_date: addDays(d, days), description: null });
		}
		// Повернення зменшують борг лише після нарахування (інакше — переплата клієнта, її поверне видача грошей)
		if (accrue) {
			const [refunds] = await conn.query(`SELECT id, number, amount, DATE(date_add) AS d FROM \`${P}orders_refunds\` WHERE id_order = ? AND amount > 0`, [orderId]);
			for (const r of refunds) wantRefunds.set(`${o.id}:${r.id}`, { ...base, document: r.number || o.reference, amount: money.D(r.amount).neg().toString(), kind: "return", doc_date: ymd(r.d), due_date: null, description: null });
		}
	}
	await applyExact(conn, "order", `${orderId}`, want);
	await apply(conn, "order_refund", `${orderId}:`, wantRefunds);
	// Гроші по замовленню — на платника замовлення
	const [ops] = await conn.query(`SELECT id FROM \`${P}money_operations\` WHERE entity = 'order' AND id_entity = ?`, [orderId]);
	for (const op of ops) await syncMoneyOp(conn, op.id);	// Облік (L5): документ змінився — у чергу проведення
	await require("../accounting/posting").enqueue(conn, "order", orderId).catch((e) => logging.error("[posting enqueue order]", orderId, e));
}

/** Операція з грошима → рух боргу (якщо є контрагент) */
async function syncMoneyOp(conn, opId) {
	const [[op]] = await conn.query(
		`SELECT m.*, DATE(m.op_date) AS d, ord.id_client AS o_client, ord.id_client_org AS o_client_org, ord.reference AS o_reference, ord.id_contract AS o_contract
		   FROM \`${P}money_operations\` m LEFT JOIN \`${P}orders\` ord ON m.entity = 'order' AND ord.id = m.id_entity WHERE m.id = ?`,
		[opId]
	);
	const want = new Map();
	if (op && op.status === "posted" && ["receipt", "payment"].includes(op.type)) {
		let party = null;
		if (op.entity === "order" && (op.o_client_org || op.o_client)) party = { type: "client", id: op.o_client_org || op.o_client };
		else if (op.id_client) party = { type: "client", id: op.id_client };
		else if (op.id_supplier) party = { type: "supplier", id: op.id_supplier };
		if (party) {
			// Надходження зменшує борг контрагента, видача — збільшує (для клієнта: повернули гроші; постачальнику: заплатили)
			const amount = op.type === "receipt" ? money.D(op.amount).neg() : money.D(op.amount);
			const kind = party.type === "client" ? (op.type === "receipt" ? "receipt" : "refund") : op.type === "payment" ? "supplier_payment" : "supplier_receipt";
			want.set(`${op.id}`, {
				id_organization: op.id_organization,
				party_type: party.type,
				id_party: party.id,
				id_contract: op.id_contract || op.o_contract || null,
				currency: op.currency,
				amount: amount.toString(),
				kind,
				doc_date: ymd(op.d),
				due_date: null,
				entity: "money_operation",
				id_entity: op.id,
				document: op.number,
				description: op.entity === "order" ? op.o_reference : op.description ? String(op.description).slice(0, 500) : null,
			});
		}
	}
	await applyExact(conn, "money", `${opId}`, want);
	// Валютний аванс змінює курс документів, які він оплатив
	const w = want.get(`${opId}`);
	if (op && (w || op.id_client || op.id_supplier || op.entity === "order"))
		await require("./fx-advances").touch(conn, op, w ? { type: w.party_type, id: w.id_party } : op.id_supplier && !op.id_client && op.entity !== "order" ? { type: "supplier", id: op.id_supplier } : { type: "client", id: op.id_client || op.o_client_org || op.o_client });
	await require("../accounting/posting").enqueue(conn, "money_operation", opId).catch((e) => logging.error("[posting enqueue money]", opId, e));
}

/** Одне джерело — один запис (ключ без префікса інших записів) */
async function applyExact(conn, source, ref, want) {
	const [[h]] = await conn.query(`SELECT id FROM ${T.s} WHERE source = ? AND source_ref = ?`, [source, ref]);
	if (!want.size) {
		if (h) await conn.query(`DELETE FROM ${T.s} WHERE id = ?`, [h.id]);
		return;
	}
	const row = want.get(ref);
	row.amount = money.D(row.amount).toFixed(4);
	if (h) await conn.query(`UPDATE ${T.s} SET ?, date_edit = NOW() WHERE id = ?`, [row, h.id]);
	else await conn.query(`INSERT INTO ${T.s} SET ?, source = ?, source_ref = ?, date_add = NOW(), date_edit = NOW()`, [row, source, ref]);
}

/** Надходження товару від постачальника (проведене) → наш борг постачальнику */
async function syncStockDoc(conn, docId) {
	const [[d]] = await conn.query(
		`SELECT d.id, d.number, d.external_number, d.type, d.status, d.id_supplier, d.currency, d.date_document, d.fee_amount, w.id_organization, w.type AS wh_type,
		        (SELECT SUM(i.qty * COALESCE(i.cost_price, 0)) FROM \`${P}products_stock_documents_items\` i WHERE i.id_document = d.id) AS total
		   FROM \`${P}products_stock_documents\` d JOIN \`${P}products_warehouses\` w ON w.id = d.id_warehouse WHERE d.id = ?`,
		[docId]
	);
	const want = new Map();
	// Надходження — наш борг постачальнику (мінус), повернення постачальнику (D5) — зменшення боргу (плюс)
	// Чужі товари (комісія, зберігання) боргу не створюють; переробка — борг за послуги переробника у базовій валюті
	if (d && d.type === "processing") ((d.total = d.fee_amount || 0), (d.currency = null));
	if (d && d.status === "posted" && ["receipt", "supplier_return", "processing"].includes(d.type) && !require("../accounting/item-groups").isForeign(d.wh_type) && d.id_supplier && Number(d.total) > 0) {
		const idOrg = d.id_organization || (await require("../organizations/organizations").defaultId());
		const currency = String(d.currency || (await require("../orders/currency").getBase())).toUpperCase();
		const c = await paymentDays(conn, null, { type: "supplier", id: d.id_supplier, org: idOrg, currency });
		const doc = ymd(d.date_document);
		want.set(`${d.id}`, {
			id_organization: idOrg,
			party_type: "supplier",
			id_party: d.id_supplier,
			id_contract: c && c.id ? c.id : null,
			currency,
			amount: d.type !== "supplier_return" ? money.D(d.total).round(money.decimalsOf(currency)).neg().toString() : money.D(d.total).round(money.decimalsOf(currency)).toString(),
			kind: "purchase",
			doc_date: doc,
			due_date: addDays(doc, c && c.days ? c.days : 0),
			entity: "stock_document",
			id_entity: d.id,
			document: d.external_number ? `${d.number} (${d.external_number})` : d.number,
			description: null,
		});
	}
	await applyExact(conn, "stock", `${docId}`, want);
}

/** Звіт комісіонера: ми винні комітенту продане мінус винагорода; або комісіонер утримав винагороду з нашого боргу */
async function syncCommission(conn, r) {
	const want = new Map();
	if (r.status === "posted")
		want.set(`${r.id}`, {
			id_organization: r.id_organization, party_type: r.direction === "issued" ? "supplier" : "client", id_party: r.id_party, id_contract: null, currency: r.currency,
			amount: (r.direction === "issued" ? money.D(r.gross).minus(r.commission) : money.D(r.commission)).neg().toString(), kind: "commission", doc_date: ymd(r.date_doc), due_date: r.direction === "issued" ? ymd(r.date_doc) : null,
			entity: "commission_report", id_entity: r.id, document: r.number, description: null,
		});
	await applyExact(conn, "commission", `${r.id}`, want);
}

/** Окремою транзакцією — для викликів поза транзакцією джерела */
async function inTx(fn) {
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
const syncMoneyOpNow = (id) => inTx((c) => syncMoneyOp(c, id)).catch((e) => logging.error("[settlements money]", id, e));
const syncStockDocNow = (id) => inTx((c) => syncStockDoc(c, id)).catch((e) => logging.error("[settlements stock]", id, e));

/**
 * Перебудувати регістр із джерел (кнопка, перший запуск, зміна налаштування).
 * only: "orders" — лише замовлення. Ручні записи не чіпаються.
 */
let rebuilding = false;
async function rebuild({ only = null } = {}) {
	if (rebuilding) return { busy: true };
	rebuilding = true;
	let n = 0;
	try {
		const [orders] = await pool.query(`SELECT id FROM \`${P}orders\` WHERE (id_client IS NOT NULL OR id_client_org IS NOT NULL) UNION SELECT DISTINCT id_entity FROM ${T.s} WHERE source = 'order'`);
		for (const r of orders) {
			await inTx((c) => syncOrder(c, Number(r.id))).catch((e) => logging.error("[settlements rebuild order]", r.id, e));
			n++;
		}
		if (only !== "orders") {
			const [ops] = await pool.query(`SELECT id FROM \`${P}money_operations\` WHERE (id_client IS NOT NULL OR id_supplier IS NOT NULL) AND entity IS NULL UNION SELECT id_entity FROM ${T.s} WHERE source = 'money'`);
			for (const r of ops) (await syncMoneyOpNow(Number(r.id)), n++);
			const [docs] = await pool.query(`SELECT id FROM \`${P}products_stock_documents\` WHERE type IN ('receipt', 'supplier_return') AND id_supplier IS NOT NULL UNION SELECT id_entity FROM ${T.s} WHERE source = 'stock'`);
			for (const r of docs) (await syncStockDocNow(Number(r.id)), n++);
		}
		logging.info({ module: "settlements" }, `rebuild done: ${n} sources`);
		return { sources: n };
	} finally {
		rebuilding = false;
	}
}

/** Крон: надходження постачальників, змінені недавно (решта джерел синхронізується одразу) */
async function reconcile({ sinceMinutes = 30 } = {}) {
	const [docs] = await pool.query(`SELECT id FROM \`${P}products_stock_documents\` WHERE type = 'receipt' AND date_edit >= NOW() - INTERVAL ? MINUTE`, [sinceMinutes]);
	for (const d of docs) await syncStockDocNow(Number(d.id));
	return { docs: docs.length };
}

/** Старт: право; перший запуск — перебудова у фоні */
async function bootstrap() {
	await ready();
	const [[any]] = await pool.query(`SELECT 1 AS x FROM ${T.s} LIMIT 1`);
	if (any) return;
	const [[has]] = await pool.query(`SELECT 1 AS x FROM \`${P}orders\` WHERE id_client IS NOT NULL LIMIT 1`);
	if (!has) return;
	logging.info({ module: "settlements" }, "initial build started");
	rebuild().catch((e) => logging.error("[settlements bootstrap]", e));
}

/* ═══ Доступ до організацій ═══ */
const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function orgClause(req, col) {
	const a = allowedOf(req);
	if (!a) return { sql: "", params: [] };
	return a.length ? { sql: ` AND ${col} IN (?)`, params: [a] } : { sql: " AND 1 = 0", params: [] };
}
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "settlements.e.forbidden");
}

/* ═══ FIFO: погашення і строки ═══ */
function today() {
	const tz = require("../../core/timezone").TZ;
	return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const daysBetween = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);

/**
 * rows (одна сторона × валюта, у порядку дати) → { balance, debts: [{ row, open }], advance, buckets, overdue, oldest_due }.
 * Для кредиторки (sign = −1) боргом є мінусові записи — знак розвертається, алгоритм той самий.
 */
function allocate(rows, sign = 1, asOf = today()) {
	const debts = [];
	let credit = money.D(0);
	let balance = money.D(0);
	for (const r of rows) {
		const a = money.D(r.amount).times(sign);
		balance = balance.plus(a);
		if (a.sign() > 0) {
			// Новий борг спершу гасить накопичену переплату
			let open = a;
			if (credit.sign() > 0) {
				const use = money.min(credit, open);
				open = open.minus(use);
				credit = credit.minus(use);
			}
			debts.push({ row: r, open });
		} else if (a.sign() < 0) {
			let pay = a.neg();
			for (const d of debts) {
				if (pay.isZero()) break;
				if (d.open.isZero()) continue;
				const use = money.min(pay, d.open);
				d.open = d.open.minus(use);
				pay = pay.minus(use);
			}
			credit = credit.plus(pay);
		}
	}
	const buckets = { current: money.D(0), d30: money.D(0), d60: money.D(0), d90: money.D(0), d90p: money.D(0) };
	let overdue = money.D(0);
	let oldestDue = null;
	for (const d of debts) {
		if (d.open.isZero()) continue;
		const due = ymd(d.row.due_date) || ymd(d.row.doc_date);
		const late = daysBetween(due, asOf);
		if (late <= 0) buckets.current = buckets.current.plus(d.open);
		else {
			overdue = overdue.plus(d.open);
			if (!oldestDue || due < oldestDue) oldestDue = due;
			const b = BUCKETS.find((x) => late >= x.from && late <= x.to);
			buckets[b.key] = buckets[b.key].plus(d.open);
		}
	}
	return { balance: balance.times(sign), advance: credit, buckets, overdue, oldest_due: oldestDue, open: debts.filter((d) => !d.open.isZero()) };
}

/**
 * Звіт за строками: side "receivable" (нам винні) / "payable" (винні ми); по контрагенту × організації × валюті.
 * Повертає рядки з сальдо, поточним, простроченим за кошиками, авансом.
 */
async function aging(req, f = {}) {
	await ready();
	const side = f.side === "payable" ? "payable" : "receivable";
	const sign = side === "payable" ? -1 : 1;
	const oc = orgClause(req, "s.id_organization");
	const where = [`1 = 1${oc.sql}`];
	const params = [...oc.params];
	if (f.id_organization) (where.push("s.id_organization = ?"), params.push(Number(f.id_organization)));
	if (/^[A-Z]{3}$/.test(String(f.currency || ""))) (where.push("s.currency = ?"), params.push(f.currency));
	if (PARTY_TYPES.includes(f.party_type)) (where.push("s.party_type = ?"), params.push(f.party_type));
	const asOf = isDate(f.as_of) ? f.as_of : today();
	where.push("s.doc_date <= ?");
	params.push(asOf);
	// Сторони з ненульовим сальдо потрібного знака
	const [keys] = await pool.query(
		`SELECT s.party_type, s.id_party, s.id_organization, s.currency, SUM(s.amount) AS bal FROM ${T.s} s WHERE ${where.join(" AND ")}
		  GROUP BY s.party_type, s.id_party, s.id_organization, s.currency HAVING SUM(s.amount) ${sign > 0 ? ">" : "<"} 0 ORDER BY ABS(SUM(s.amount)) DESC LIMIT ${Math.min(50000, Number(f.max) || 1000)}`,
		params
	);
	if (!keys.length) return { rows: [], totals: [] };
	const names = await partyNames(keys);
	const out = [];
	for (const k of keys) {
		const [rows] = await pool.query(`SELECT amount, doc_date, due_date FROM ${T.s} WHERE party_type = ? AND id_party = ? AND id_organization = ? AND currency = ? AND doc_date <= ? ORDER BY doc_date, id`, [
			k.party_type,
			k.id_party,
			k.id_organization,
			k.currency,
			asOf,
		]);
		const a = allocate(rows, sign, asOf);
		const dp = money.decimalsOf(k.currency);
		const name = names.get(`${k.party_type}:${k.id_party}`) || {};
		const q = String(f.q || "").trim().toLowerCase();
		if (q && !String(name.name || "").toLowerCase().includes(q)) continue;
		if (f.overdue_only && a.overdue.isZero()) continue;
		out.push({
			party_type: k.party_type,
			id_party: Number(k.id_party),
			name: name.name || `#${k.id_party}`,
			organization: name.org || null,
			id_organization: Number(k.id_organization),
			currency: k.currency,
			balance: money.D(k.bal).times(sign).toFixed(dp),
			current: a.buckets.current.toFixed(dp),
			d30: a.buckets.d30.toFixed(dp),
			d60: a.buckets.d60.toFixed(dp),
			d90: a.buckets.d90.toFixed(dp),
			d90p: a.buckets.d90p.toFixed(dp),
			overdue: a.overdue.toFixed(dp),
			oldest_due: a.oldest_due,
		});
	}
	const orgNames = await orgMap();
	out.forEach((r) => (r.organization = orgNames.get(r.id_organization) || ""));
	// Підсумки по валютах
	const tot = new Map();
	for (const r of out) {
		const t = tot.get(r.currency) || { currency: r.currency, balance: money.D(0), current: money.D(0), d30: money.D(0), d60: money.D(0), d90: money.D(0), d90p: money.D(0), overdue: money.D(0) };
		for (const k of ["balance", "current", "d30", "d60", "d90", "d90p", "overdue"]) t[k] = t[k].plus(r[k]);
		tot.set(r.currency, t);
	}
	return {
		as_of: asOf,
		rows: out,
		totals: [...tot.values()].map((t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, k === "currency" ? v : v.toFixed(money.decimalsOf(t.currency))]))),
	};
}

async function orgMap() {
	const [rows] = await pool.query(`SELECT id, name_short FROM ${T.org}`);
	return new Map(rows.map((r) => [Number(r.id), r.name_short]));
}

/** Назви контрагентів: Map("client:5" → { name }) */
async function partyNames(keys) {
	const out = new Map();
	const clients = [...new Set(keys.filter((k) => k.party_type === "client").map((k) => Number(k.id_party)))];
	const suppliers = [...new Set(keys.filter((k) => k.party_type === "supplier").map((k) => Number(k.id_party)))];
	if (clients.length) {
		const [r] = await pool.query(`SELECT id, display_name AS name FROM \`${P}clients\` WHERE id IN (?)`, [clients]);
		r.forEach((x) => out.set(`client:${x.id}`, { name: x.name }));
	}
	if (suppliers.length) {
		const [r] = await pool.query(`SELECT id, name FROM \`${P}products_suppliers\` WHERE id IN (?)`, [suppliers]);
		r.forEach((x) => out.set(`supplier:${x.id}`, { name: x.name }));
	}
	return out;
}

/** Контрагент: сальдо по організаціях і валютах + рух з фільтром (організація, валюта, договір, період) */
async function party(req, type, id, f = {}) {
	await ready();
	if (!PARTY_TYPES.includes(type)) throw httpErr(404, "settlements.e.not_found");
	const name = (await partyNames([{ party_type: type, id_party: id }])).get(`${type}:${id}`);
	if (!name) throw httpErr(404, "settlements.e.not_found");
	const oc = orgClause(req, "s.id_organization");
	const [sums] = await pool.query(
		`SELECT s.id_organization, s.currency, SUM(s.amount) AS bal, COUNT(*) AS n FROM ${T.s} s WHERE s.party_type = ? AND s.id_party = ?${oc.sql} GROUP BY s.id_organization, s.currency ORDER BY s.id_organization, s.currency`,
		[type, id, ...oc.params]
	);
	const orgNames = await orgMap();
	const balances = [];
	for (const b of sums) {
		const [rows] = await pool.query(`SELECT amount, doc_date, due_date FROM ${T.s} WHERE party_type = ? AND id_party = ? AND id_organization = ? AND currency = ? ORDER BY doc_date, id`, [type, id, b.id_organization, b.currency]);
		const recv = allocate(rows, 1);
		const pay = allocate(rows, -1);
		const dp = money.decimalsOf(b.currency);
		balances.push({
			id_organization: Number(b.id_organization),
			organization: orgNames.get(Number(b.id_organization)) || "",
			currency: b.currency,
			balance: money.D(b.bal).toFixed(dp),
			overdue_receivable: recv.overdue.toFixed(dp),
			overdue_payable: pay.overdue.toFixed(dp),
			oldest_due: money.D(b.bal).sign() > 0 ? recv.oldest_due : pay.oldest_due,
			credit: await credit(req, { id_organization: b.id_organization, id_client: type === "client" ? id : null, currency: b.currency }).catch(() => null),
		});
	}
	// Рух
	const where = [`s.party_type = ? AND s.id_party = ?${oc.sql}`];
	const params = [type, id, ...oc.params];
	if (f.id_organization) (where.push("s.id_organization = ?"), params.push(Number(f.id_organization)));
	if (/^[A-Z]{3}$/.test(String(f.currency || ""))) (where.push("s.currency = ?"), params.push(f.currency));
	if (f.id_contract) (where.push("s.id_contract = ?"), params.push(Number(f.id_contract)));
	if (isDate(f.from)) (where.push("s.doc_date >= ?"), params.push(f.from));
	if (isDate(f.to)) (where.push("s.doc_date <= ?"), params.push(f.to));
	const [moves] = await pool.query(
		`SELECT s.id, s.id_organization, s.id_contract, c.number AS contract_number, s.currency, s.amount, s.kind, DATE_FORMAT(s.doc_date, '%Y-%m-%d') AS doc_date, DATE_FORMAT(s.due_date, '%Y-%m-%d') AS due_date,
		        s.source, s.entity, s.id_entity, s.document, s.description, s.meta, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name
		   FROM ${T.s} s LEFT JOIN ${T.c} c ON c.id = s.id_contract LEFT JOIN \`${P}users\` u ON u.id = s.id_user
		  WHERE ${where.join(" AND ")} ORDER BY s.doc_date DESC, s.id DESC LIMIT 500`,
		params
	);
	const [contracts] = await pool.query(`SELECT DISTINCT c.id, c.number FROM ${T.s} s JOIN ${T.c} c ON c.id = s.id_contract WHERE s.party_type = ? AND s.id_party = ?${oc.sql} ORDER BY c.number`, [type, id, ...oc.params]);
	return {
		party: { type, id, name: name.name },
		balances,
		contracts,
		moves: moves.map(({ meta, ...m }) => ({ ...m, ...(typeof meta === "string" ? JSON.parse(meta) : meta || {}), id: Number(m.id), amount: money.D(m.amount).toFixed(money.decimalsOf(m.currency)), organization: orgNames.get(Number(m.id_organization)) || "" })),
	};
}

/* ═══ Коригування і взаємозалік ═══ */
async function adjust(req, b) {
	await ready();
	if (!PARTY_TYPES.includes(b.party_type)) throw httpErr(400, "settlements.e.party");
	const idOrg = Number(b.id_organization);
	assertOrg(req, idOrg);
	const [[org]] = await pool.query(`SELECT id FROM ${T.org} WHERE id = ?`, [idOrg]);
	if (!org) throw httpErr(400, "settlements.e.organization");
	const currency = String(b.currency || "").toUpperCase();
	if (!/^[A-Z]{3}$/.test(currency)) throw httpErr(400, "settlements.e.currency");
	if (!isDate(b.doc_date)) throw httpErr(400, "settlements.e.date");
	let amt;
	try {
		amt = money.D(b.amount).round(money.decimalsOf(currency));
	} catch (e) {
		throw httpErr(400, "settlements.e.amount");
	}
	if (amt.sign() <= 0) throw httpErr(400, "settlements.e.amount");
	const reason = String(b.reason || "").trim().slice(0, 500);
	if (!reason) throw httpErr(400, "settlements.e.reason");
	const action = b.action || (b.offset ? "offset" : "adjustment");
	if (!["adjustment", "offset", "writeoff", "claim"].includes(action) || (action === "offset") !== !!b.offset) throw httpErr(400, "settlements.e.action");
	// Документи, що проводяться, — лише у відкритий період
	const posted = action !== "adjustment";
	if (posted) await require("../accounting/periods").assertOpen(req, idOrg, b.doc_date);
	let meta = null;
	// Напрям: increase — борг контрагента перед нами більшає (або наш перед ним меншає), decrease — навпаки
	let signed = b.direction === "decrease" ? amt.neg() : amt;
	if (action === "writeoff") {
		if (!WRITEOFF_BASES.includes(b.basis)) throw httpErr(400, "settlements.e.basis");
		const [[bal]] = await pool.query(`SELECT COALESCE(SUM(amount), 0) AS v FROM ${T.s} WHERE party_type = ? AND id_party = ? AND id_organization = ? AND currency = ?`, [b.party_type, Number(b.id_party), idOrg, currency]);
		const left = money.D(bal.v);
		// Списати можна лише наявне сальдо: нам винні — запис "−", винні ми — "+"
		if (amt.gt(left.abs())) throw httpErr(409, "settlements.e.over_balance", { amount: `${left.abs().toFixed(money.decimalsOf(currency))} ${currency}` });
		signed = left.sign() > 0 ? amt.neg() : amt;
		meta = { basis: b.basis };
		if (left.sign() > 0 && b.party_type === "client") {
			const sp = require("./settlements-postings");
			const free = await sp.freeReserve(idOrg, b.doc_date);
			meta.reserve = money.min(free, await sp.toBase(amt.toString(), currency, b.doc_date)).round(2).toString();
		}
	}
	const idUser = req.user.userId || req.user.id;
	const ref = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
	const contractOf = async (idContract, type, idParty) => {
		if (!Number(idContract)) return null;
		const [[c]] = await pool.query(`SELECT id, id_organization, id_client, id_supplier FROM ${T.c} WHERE id = ?`, [Number(idContract)]);
		if (!c || c.id_organization !== idOrg || (type === "client" ? c.id_client : c.id_supplier) !== Number(idParty)) throw httpErr(400, "settlements.e.contract");
		return c.id;
	};
	const rows = [
		{
			id_organization: idOrg,
			party_type: b.party_type,
			id_party: Number(b.id_party),
			id_contract: await contractOf(b.id_contract, b.party_type, b.id_party),
			currency,
			amount: signed.toFixed(4),
			kind: action === "adjustment" && b.opening ? "opening" : action,
			doc_date: b.doc_date,
			due_date: signed.sign() < 0 ? null : b.doc_date,
			source: "manual",
			source_ref: ref + ":a",
			document: String(b.document || "").trim().slice(0, 128) || null,
			description: reason,
			id_user: idUser,
			meta: meta ? JSON.stringify(meta) : null,
		},
	];
	// Взаємозалік: той самий борг закривається в іншого контрагента протилежним записом
	if (b.offset) {
		if (!PARTY_TYPES.includes(b.offset.party_type) || !Number(b.offset.id_party)) throw httpErr(400, "settlements.e.party");
		if (b.offset.party_type === b.party_type && Number(b.offset.id_party) === Number(b.id_party)) throw httpErr(400, "settlements.e.same_party");
		rows.push({
			...rows[0],
			party_type: b.offset.party_type,
			id_party: Number(b.offset.id_party),
			id_contract: await contractOf(b.offset.id_contract, b.offset.party_type, b.offset.id_party),
			amount: signed.neg().toFixed(4),
			due_date: null,
			source_ref: ref + ":b",
		});
	}
	await inTx(async (conn) => {
		for (const [i, r] of rows.entries()) {
			const [x] = await conn.query(`INSERT INTO ${T.s} SET ?, date_add = NOW(), date_edit = NOW()`, [r]);
			if (posted && i === 0) await require("../accounting/posting").enqueue(conn, "settlement", x.insertId);
		}
	});
	return { ok: true, ref };
}

/** Видалити ручний запис (разом з парою взаємозаліку) */
async function removeManual(req, id) {
	const [[r]] = await pool.query(`SELECT id, id_organization, source, source_ref, kind, doc_date FROM ${T.s} WHERE id = ?`, [id]);
	if (!r) throw httpErr(404, "settlements.e.not_found");
	assertOrg(req, r.id_organization);
	if (r.source !== "manual") throw httpErr(409, "settlements.e.auto");
	const base = String(r.source_ref).replace(/:[ab]$/, "");
	const posted = require("./settlements-postings").KINDS.includes(r.kind);
	if (posted) await require("../accounting/periods").assertOpen(req, r.id_organization, ymd(r.doc_date));
	await inTx(async (conn) => {
		const [[first]] = await conn.query(`SELECT id FROM ${T.s} WHERE source = 'manual' AND source_ref = ? FOR UPDATE`, [base + ":a"]);
		await conn.query(`DELETE FROM ${T.s} WHERE source = 'manual' AND source_ref IN (?, ?)`, [base + ":a", base + ":b"]);
		// Документа більше немає — черга зробить сторно
		if (posted && first) await require("../accounting/posting").enqueue(conn, "settlement", first.id);
	});
	return { ok: true };
}

/* ═══ Акт звірки ═══ */
async function act(req, { party_type, id_party, id_organization, currency, id_contract = null, from, to }) {
	await ready();
	assertOrg(req, id_organization);
	if (!PARTY_TYPES.includes(party_type) || !isDate(from) || !isDate(to) || to < from) throw httpErr(400, "settlements.e.period");
	const name = (await partyNames([{ party_type, id_party }])).get(`${party_type}:${id_party}`);
	if (!name) throw httpErr(404, "settlements.e.not_found");
	const where = "party_type = ? AND id_party = ? AND id_organization = ? AND currency = ?" + (id_contract ? " AND id_contract = ?" : "");
	const params = [party_type, id_party, id_organization, currency, ...(id_contract ? [id_contract] : [])];
	const [[open]] = await pool.query(`SELECT COALESCE(SUM(amount), 0) AS v FROM ${T.s} WHERE ${where} AND doc_date < ?`, [...params, from]);
	const [rows] = await pool.query(
		`SELECT DATE_FORMAT(doc_date, '%Y-%m-%d') AS doc_date, kind, amount, document, description FROM ${T.s} WHERE ${where} AND doc_date BETWEEN ? AND ? ORDER BY doc_date, id`,
		[...params, from, to]
	);
	const dp = money.decimalsOf(currency);
	let debit = money.D(0);
	let credit = money.D(0);
	const lines = rows.map((r) => {
		const a = money.D(r.amount);
		if (a.sign() > 0) debit = debit.plus(a);
		else credit = credit.plus(a.neg());
		return { ...r, debit: a.sign() > 0 ? a.toFixed(dp) : null, credit: a.sign() < 0 ? a.neg().toFixed(dp) : null };
	});
	const opening = money.D(open.v);
	const closing = opening.plus(debit).minus(credit);
	const seller = await require("../organizations/organizations").seller(id_organization, { currency });
	let contract = null;
	if (id_contract) {
		const [[c]] = await pool.query(`SELECT number, date_sign FROM ${T.c} WHERE id = ?`, [id_contract]);
		contract = c || null;
	}
	return { party: { type: party_type, id: id_party, name: name.name }, seller, contract, currency, from, to, opening: opening.toFixed(dp), debit: debit.toFixed(dp), credit: credit.toFixed(dp), closing: closing.toFixed(dp), lines };
}

/* ═══ Кредитний ліміт ═══ */
/**
 * Стан кредиту клієнта: ліміт з договору (вказаного або основного договору продажу), борг (сальдо > 0) за договором
 * (якщо ліміт на договорі) у валюті, прострочене. { limit, debt, overdue, available, exceeded, contract }
 */
async function credit(req, { id_organization, id_client, currency, id_contract = null, extra = 0 }) {
	if (!id_client || !id_organization) return null;
	let c = null;
	if (id_contract) [[c]] = await pool.query(`SELECT id, number, credit_limit, currency FROM ${T.c} WHERE id = ?`, [id_contract]);
	if (!c) [[c]] = await pool.query(`SELECT id, number, credit_limit, currency FROM ${T.c} WHERE id_organization = ? AND id_client = ? AND kind = 'sale' AND status = 'active' AND is_default = 1 AND currency = ? LIMIT 1`, [id_organization, id_client, currency]);
	const cur = c ? c.currency : currency;
	const [rows] = await pool.query(`SELECT amount, doc_date, due_date FROM ${T.s} WHERE party_type = 'client' AND id_party = ? AND id_organization = ? AND currency = ? ORDER BY doc_date, id`, [id_client, id_organization, cur]);
	const a = allocate(rows, 1);
	const dp = money.decimalsOf(cur);
	const debt = a.balance.sign() > 0 ? a.balance : money.D(0);
	const limit = c && c.credit_limit !== null ? money.D(c.credit_limit) : null;
	const after = debt.plus(extra || 0);
	return {
		contract: c ? { id: c.id, number: c.number } : null,
		currency: cur,
		balance: a.balance.toFixed(dp),
		debt: debt.toFixed(dp),
		overdue: a.overdue.toFixed(dp),
		oldest_due: a.oldest_due,
		limit: limit ? limit.toFixed(dp) : null,
		available: limit ? money.max(limit.minus(debt), 0).toFixed(dp) : null,
		exceeded: !!(limit && after.gt(limit)),
	};
}

/** Для картки замовлення / угоди: стан розрахунків клієнта або null (немає права, немає боргу й ліміту) */
async function infoFor(req, { id_organization, id_client, currency, id_contract = null }) {
	if (!require("../authorization/authorization").hasPermission(req, PAGE, "view") || !id_client || !id_organization) return null;
	const info = await credit(req, { id_organization, id_client, currency, id_contract });
	if (!info || (money.D(info.balance).isZero() && !info.limit)) return null;
	return { ...info, id_client };
}

/** Перевірка перед створенням замовлення: { mode, info } або кидає 409 (block) */
async function checkOrder(req, { id_organization, id_client, currency, amount }) {
	const s = await getSettings();
	if (s.credit_check === "off" || !id_client) return null;
	const info = await credit(req, { id_organization, id_client, currency, extra: amount });
	if (!info || (!info.exceeded && money.D(info.overdue).isZero())) return null;
	if (s.credit_check === "block" && info.exceeded) throw httpErr(409, "settlements.e.credit_exceeded", { limit: `${info.limit} ${info.currency}`, debt: `${info.debt} ${info.currency}` });
	return { mode: s.credit_check, info };
}

/* ═══ Нагадування про прострочені борги ═══ */
async function daily() {
	await ready();
	const s = await getSettings();
	if (!s.reminder_days.length) return { sent: 0 };
	const d = today();
	const [keys] = await pool.query(`SELECT id_party, id_organization, currency FROM ${T.s} WHERE party_type = 'client' GROUP BY id_party, id_organization, currency HAVING SUM(amount) > 0`);
	let sent = 0;
	for (const k of keys) {
		const [rows] = await pool.query(`SELECT amount, doc_date, due_date, id_contract FROM ${T.s} WHERE party_type = 'client' AND id_party = ? AND id_organization = ? AND currency = ? ORDER BY doc_date, id`, [k.id_party, k.id_organization, k.currency]);
		const a = allocate(rows, 1, d);
		if (a.overdue.isZero() || !a.oldest_due) continue;
		const late = daysBetween(a.oldest_due, d);
		if (!s.reminder_days.includes(late)) continue;
		// Кому: відповідальний за договір найстарішого боргу → менеджер клієнта
		const oldest = a.open.find((x) => (ymd(x.row.due_date) || ymd(x.row.doc_date)) === a.oldest_due);
		let idUser = null;
		if (oldest && oldest.row.id_contract) {
			const [[c]] = await pool.query(`SELECT id_user FROM ${T.c} WHERE id = ?`, [oldest.row.id_contract]);
			idUser = c ? c.id_user : null;
		}
		if (!idUser) {
			const [[cl]] = await pool.query(`SELECT id_manager FROM \`${P}clients\` WHERE id = ?`, [k.id_party]);
			idUser = cl ? cl.id_manager : null;
		}
		if (!idUser) continue;
		const [[cl]] = await pool.query(`SELECT display_name FROM \`${P}clients\` WHERE id = ?`, [k.id_party]);
		const amount = `${a.overdue.toFixed(money.decimalsOf(k.currency))} ${k.currency}`;
		Promise.resolve(
			require("../notifications").notify({
				type: "settlements.overdue",
				channels: ["inapp", "webpush"],
				audience: { user: Number(idUser) },
				key: `settle_overdue_${k.id_party}_${k.id_organization}_${k.currency}_${a.oldest_due}_${late}`,
				priority: 6,
				payload: { title: tSys("settlements.n.overdue", { days: String(late), amount }), message: cl ? cl.display_name : `#${k.id_party}`, url: `/finance/settlements/client/${k.id_party}/`, date: new Date().toISOString() },
			})
		).catch((e) => logging.error(e));
		sent++;
	}
	return { sent };
}

module.exports = {
	PARTY_TYPES, KINDS, WRITEOFF_BASES, ready, bootstrap, getSettings, saveSettings, syncOrder, syncMoneyOp, syncMoneyOpNow, syncStockDoc, syncStockDocNow, syncCommission, rebuild, reconcile,
	allocate, aging, party, adjust, removeManual, act, credit, infoFor, checkOrder, daily, today,
};
