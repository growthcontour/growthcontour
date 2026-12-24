"use strict";

/**
 * Запаси в обліку (етап L8): вартісна оцінка складських рухів, додаткові витрати на партію, товари в дорозі.
 *
 *   <prefix>inventory_valuation    — оцінка кожного руху "on_hand" (products_stock_movements): кількість, ціна одиниці,
 *                                    сума в основній валюті, залишок і вартість після руху, ознака "оцінка приблизна"
 *   <prefix>inventory_layers       — залишки партій FIFO (що лишилось від кожного надходження)
 *   <prefix>inventory_landed_costs — додаткові витрати на надходження (доставка, мито, страхування…)
 *   <prefix>inventory_dirty        — черга товарів до переоцінки (ставить stock.adjust у транзакції руху)
 *
 * Оцінка — похідний регістр: для товару (з варіантом) вся історія рухів перераховується по складах у порядку часу.
 * Склад належить організації (products_warehouses.id_organization, інакше основна). Метод оцінки вибуття (fifo / average)
 * і база розподілу додаткових витрат (value — вартість, qty — кількість, weight — вага) беруться з облікової політики
 * організації (controllers/accounting/policies.js), чинної на дату руху / документа. Зміна методу з дати: залишок
 * за середньою стає однією партією FIFO; при переході з FIFO на середню вартість партій стає вартістю залишку.
 * Розподіл за вагою: вага товару (з поправкою варіанта) у кілограмах × кількість; без ваги в документі — за вартістю.
 *   надходження         — ціна з документа (в основній валюті) + додаткові витрати на одиницю
 *   переміщення (в)     — за вартістю вибуття з парного складу того самого документа
 *   повернення замовлення — за середньою собівартістю продажу цього замовлення
 *   сторно (REVERSAL…)  — за ціною руху, який сторнується
 *   інші надходження    — ціна руху, інакше поточна середня, остання відома, собівартість товару ("приблизна")
 *   вибуття             — FIFO (з шарів) або середня (вартість / кількість); нестача шарів — остання відома ціна ("приблизна")
 * Змінені суми ставлять у чергу проведень (L5) складські документи і замовлення: провайдери "stock_doc",
 * "landed_cost", а замовлення бере собівартість продажу й повернень з оцінки (order.cogs, refund.cogs).
 * Склад типу "transit" — товари в дорозі: проведення на окремий рахунок (змінні doc.transit / to_transit / from_transit).
 *
 * Право accounting.inventory: view — залишки, рухи, черга; add / edit — додаткові витрати, перерахунок; delete — витрати.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const scope = require("../authorization/access-scope");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	val: `\`${P}inventory_valuation\``,
	lay: `\`${P}inventory_layers\``,
	lc: `\`${P}inventory_landed_costs\``,
	dirty: `\`${P}inventory_dirty\``,
	mv: `\`${P}products_stock_movements\``,
	wh: `\`${P}products_warehouses\``,
	doc: `\`${P}products_stock_documents\``,
	org: `\`${P}organizations\``,
};
const { D } = money;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
// Множники одиниць ваги до кілограма (products.weight_unit)
const KG = { kg: "1", g: "0.001", lb: "0.45359237", oz: "0.028349523125" };
const DOC_REF = "stock_document";
const MAX_ATTEMPTS = 5;
const UNIT_DP = 6;

/* ═══ Права ═══ */
const PAGE = "accounting.inventory";
const PAGE_NAMES = { en: "Inventory valuation", uk: "Запаси в обліку", de: "Bestandsbewertung", es: "Valoración de existencias", fr: "Valorisation des stocks", it: "Valutazione delle scorte", pl: "Wycena zapasów", nl: "Voorraadwaardering", pt: "Valorização de estoques", ja: "在庫評価", ko: "재고 평가", zh: "存货计价" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 8)`, [PAGE, parent ? parent.id : null]);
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

/* ═══ Доступ до організацій ═══ */
const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function orgClause(req, col) {
	const a = allowedOf(req);
	if (!a) return { sql: "", params: [] };
	return a.length ? { sql: ` AND ${col} IN (?)`, params: [a] } : { sql: " AND 1 = 0", params: [] };
}
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "inventory.e.forbidden");
}

/* ═══ Черга переоцінки ═══ */
/** Позначити товар до переоцінки (у транзакції руху, якщо передано conn) */
async function markDirty(q, idProduct, idVariant = 0) {
	if (!Number(idProduct)) return;
	await (q || pool).query(
		`INSERT INTO ${T.dirty} (id_product, id_variant, seq, attempts, date_queued) VALUES (?, ?, 1, 0, NOW())
		 ON DUPLICATE KEY UPDATE seq = seq + 1, attempts = 0, error = NULL, date_queued = NOW()`,
		[Number(idProduct), Number(idVariant) || 0]
	);
}
async function markDocument(q, idDocument) {
	const [items] = await (q || pool).query(`SELECT DISTINCT id_product, id_variant FROM ${T.mv} WHERE ref_type = ? AND ref_id = ?`, [DOC_REF, Number(idDocument)]);
	for (const it of items) await markDirty(q, it.id_product, it.id_variant);
	return items.length;
}
/** Усі товари з рухами (кнопка "Перерахувати все", зміна політики) */
async function markAll(idOrg = null) {
	await ready();
	const [r] = await pool.query(
		`INSERT INTO ${T.dirty} (id_product, id_variant, seq, attempts, date_queued)
		 SELECT DISTINCT m.id_product, m.id_variant, 1, 0, NOW() FROM ${T.mv} m JOIN ${T.wh} w ON w.id = m.id_warehouse
		  WHERE m.field = 'on_hand'${idOrg ? " AND (w.id_organization = ? OR (w.id_organization IS NULL AND ? = (SELECT id FROM " + T.org + " WHERE is_default = 1 LIMIT 1)))" : ""}
		 ON DUPLICATE KEY UPDATE seq = seq + 1, attempts = 0, error = NULL, date_queued = NOW()`,
		idOrg ? [Number(idOrg), Number(idOrg)] : []
	);
	return { queued: Number(r.affectedRows) || 0 };
}

/* ═══ Політика організацій (для сторінки: чинні на сьогодні) ═══ */
async function policies(req) {
	await ready();
	const orgs = await require("../organizations/organizations").options(req);
	const pol = require("./policies");
	const out = [];
	for (const o of orgs) {
		const c = await pol.at(o.id);
		out.push({ id_organization: Number(o.id), name: o.name_short, method: c.settings.inventory.method, allocation: c.settings.inventory.allocation, negative: c.settings.inventory.negative, version: c.version, date_from: c.date_from });
	}
	return out;
}

/* ═══ Оцінка товару ═══ */
const avgOf = (s) => (s.qty.sign() > 0 && s.value.sign() > 0 ? s.value.div(s.qty, UNIT_DP) : null);

/**
 * Частки товарів надходження в додаткових витратах: [{ id_product, id_variant, qty, share }] за базою політики
 * (вартість, кількість, вага); нульова вага чи вартість у документі — вартість, далі кількість.
 */
async function landedShares(idDocument, base) {
	const [lines] = await pool.query(
		`SELECT m.id_product, m.id_variant, SUM(m.qty) AS q, SUM(m.qty * COALESCE(m.cost_price, 0)) AS v,
		        MAX(p.weight) AS weight, MAX(p.weight_unit) AS weight_unit, MAX(pv.weight_impact) AS weight_impact
		   FROM ${T.mv} m JOIN \`${P}products\` p ON p.id = m.id_product LEFT JOIN \`${P}products_variants\` pv ON pv.id = m.id_variant AND m.id_variant > 0
		  WHERE m.ref_type = ? AND m.ref_id = ? AND m.type = 'receipt' AND m.field = 'on_hand' AND (m.comment IS NULL OR m.comment NOT LIKE 'REVERSAL%') GROUP BY m.id_product, m.id_variant`,
		[DOC_REF, idDocument]
	);
	// Вага рядка в кг: (вага товару + поправка варіанта) × множник одиниці × кількість
	const kgOf = (l) => {
		const w = D(l.weight || 0).plus(l.weight_impact || 0);
		const k = KG[String(l.weight_unit || "kg").toLowerCase()] || KG.kg;
		return w.sign() > 0 ? w.times(k).times(l.q || 0) : D(0);
	};
	const sum = (f) => lines.reduce((a, l) => a.plus(f(l)), D(0));
	const totV = sum((l) => l.v || 0);
	const totQ = sum((l) => l.q || 0);
	const totW = sum(kgOf);
	const shareOf = (l) => {
		if (base === "weight" && totW.sign() > 0) return kgOf(l).div(totW, 12);
		if (base !== "qty" && totV.sign() > 0) return D(l.v || 0).div(totV, 12);
		return totQ.sign() > 0 ? D(l.q).div(totQ, 12) : D(0);
	};
	return lines.map((l) => ({ id_product: Number(l.id_product), id_variant: Number(l.id_variant), qty: String(l.q || 0), share: shareOf(l) }));
}

/** Частки продукції у вартості переробки: задані (share) або за кількістю */
function outputShares(items) {
	const w = items.map((i) => (i.share == null ? D(i.qty) : D(i.share)));
	const all = w.reduce((a, x) => a.plus(x), D(0));
	return w.map((x) => (all.sign() > 0 ? x.div(all, 12) : D(0)));
}
/** Ціна одиниці продукції переробки; null — матеріали документа ще не оцінені */
async function outputUnit(idDocument, idProduct, idVariant) {
	const [[doc]] = await pool.query(`SELECT fee_amount FROM ${T.doc} WHERE id = ?`, [idDocument]);
	const [items] = await pool.query(`SELECT id_product, id_variant, qty, share, role FROM \`${P}products_stock_documents_items\` WHERE id_document = ?`, [idDocument]);
	const [[v]] = await pool.query(`SELECT COUNT(DISTINCT id_product, id_variant) AS n, COALESCE(SUM(-amount), 0) AS a FROM ${T.val} WHERE ref_type = ? AND ref_id = ? AND type = 'processing_out' AND qty < 0`, [DOC_REF, idDocument]);
	const ins = new Set(items.filter((i) => i.role === "in").map((i) => `${i.id_product}:${i.id_variant}`));
	if (!doc || Number(v.n) < ins.size) return null;
	const outs = items.filter((i) => i.role === "out");
	const i = outs.findIndex((x) => Number(x.id_product) === Number(idProduct) && Number(x.id_variant) === Number(idVariant));
	if (i < 0) return null;
	return D(v.a).plus(doc.fee_amount || 0).times(outputShares(outs)[i]).div(outs[i].qty, UNIT_DP);
}

/** Курс надходження у валюті: сума рухів у базовій валюті ÷ сума рядків у валюті документа (null — цін немає) */
async function receiptRate(idDocument) {
	const [[b]] = await pool.query(`SELECT SUM(qty * COALESCE(cost_price, 0)) AS v FROM ${T.mv} WHERE ref_type = ? AND ref_id = ? AND type = 'receipt' AND field = 'on_hand' AND (comment IS NULL OR comment NOT LIKE 'REVERSAL%')`, [DOC_REF, Number(idDocument)]);
	const [[c]] = await pool.query(`SELECT SUM(qty * COALESCE(cost_price, 0)) AS v FROM \`${P}products_stock_documents_items\` WHERE id_document = ?`, [Number(idDocument)]);
	return b && c && D(b.v || 0).sign() > 0 && D(c.v || 0).sign() > 0 ? { rate: D(b.v).div(c.v, 10), total: D(c.v) } : null;
}
/** Поправка ціни надходження на курс валютного авансу: множник до ціни рухів (null — авансу не було або політика його переоцінює) */
async function advanceFactor(doc, settings) {
	const fx = require("../finance/fx-advances");
	if (!fx.active({ settings })) return null;
	const c = await fx.coverOf("stock", doc.id);
	const r = c && (await receiptRate(doc.id));
	return r ? fx.blend(c, r.rate).div(r.rate, 12) : null;
}

/** Додаткові витрати надходження за товарами (входять в оцінку, але мають власну проводку): Map(товар → сума) */
async function landedByProduct(doc, idOrg) {
	const [[lc]] = await pool.query(`SELECT SUM(amount_base) AS a FROM ${T.lc} WHERE id_document = ?`, [doc.id]);
	const total = D((lc && lc.a) || 0);
	const out = new Map();
	if (total.isZero()) return out;
	const pol = await require("./policies").at(idOrg, ymd(doc.date_document));
	for (const x of await landedShares(doc.id, pol.settings.inventory.allocation)) out.set(x.id_product, (out.get(x.id_product) || D(0)).plus(total.times(x.share)));
	return out;
}
/** Вартість рухів надходження без додаткових витрат */
function withoutLanded(vs, landed) {
	const sums = new Map();
	for (const v of vs) sums.set(Number(v.id_product), (sums.get(Number(v.id_product)) || D(0)).plus(v.amount));
	return vs.map((v) => {
		const id = Number(v.id_product);
		const extra = landed.get(id);
		const sum = sums.get(id);
		return !extra || sum.isZero() ? v : { ...v, amount: D(v.amount).minus(extra.times(v.amount).div(sum, 12)).round(4).toString() };
	});
}

/**
 * Переоцінити всю історію товару (варіанта) по всіх складах. Повертає { moves, changed: [{ ref_type, ref_id }] }.
 */
async function valueItem(idProduct, idVariant = 0) {
	idProduct = Number(idProduct);
	idVariant = Number(idVariant) || 0;
	const [moves] = await pool.query(
		`SELECT m.id, m.id_warehouse, m.type, m.qty, m.cost_price, m.ref_type, m.ref_id, m.comment, m.date_add, w.id_organization, w.type AS wh_type
		   FROM ${T.mv} m JOIN ${T.wh} w ON w.id = m.id_warehouse
		  WHERE m.id_product = ? AND m.id_variant = ? AND m.field = 'on_hand' ORDER BY m.date_add, m.id`,
		[idProduct, idVariant]
	);
	const [[def]] = await pool.query(`SELECT id FROM ${T.org} WHERE is_default = 1 LIMIT 1`);
	const defOrg = def ? Number(def.id) : null;
	const policyAt = await require("./policies").resolver();
	const dayOf = (v) => String(v instanceof Date ? v.toISOString() : v || "").slice(0, 10);
	const [[prod]] = idVariant
		? await pool.query(`SELECT COALESCE(v.cost_price, p.cost_price) AS cost FROM \`${P}products_variants\` v JOIN \`${P}products\` p ON p.id = v.id_product WHERE v.id = ?`, [idVariant])
		: await pool.query(`SELECT cost_price AS cost FROM \`${P}products\` WHERE id = ?`, [idProduct]);
	const fallback = prod && prod.cost != null ? D(prod.cost) : null;

	// Додаткові витрати на одиницю: документ → частка цього товару
	const docIds = [...new Set(moves.filter((m) => m.ref_type === DOC_REF && m.type === "receipt").map((m) => Number(m.ref_id)))];
	const landed = new Map();
	if (docIds.length) {
		const [lcs] = await pool.query(`SELECT id_document, SUM(amount_base) AS amount FROM ${T.lc} WHERE id_document IN (?) GROUP BY id_document`, [docIds]);
		for (const lc of lcs) {
			if (D(lc.amount).isZero()) continue;
			const [[doc]] = await pool.query(`SELECT d.status, d.date_document, w.id_organization FROM ${T.doc} d JOIN ${T.wh} w ON w.id = d.id_warehouse WHERE d.id = ?`, [lc.id_document]);
			if (!doc || doc.status !== "posted") continue;
			const base = policyAt(Number(doc.id_organization) || defOrg, dayOf(doc.date_document)).inventory.allocation;
			const mine = (await landedShares(lc.id_document, base)).find((l) => l.id_product === idProduct && l.id_variant === idVariant);
			if (!mine || !D(mine.qty).sign()) continue;
			landed.set(Number(lc.id_document), D(lc.amount).times(mine.share).div(mine.qty, UNIT_DP));
		}
	}

	// Валютні надходження, оплачені авансом: ціна авансованої частини — за курсом авансу
	const advanced = new Map();
	if (docIds.length) {
		const baseCur = await require("../orders/currency").getBase();
		const [fdocs] = await pool.query(`SELECT d.id, d.date_document, w.id_organization FROM ${T.doc} d JOIN ${T.wh} w ON w.id = d.id_warehouse WHERE d.id IN (?) AND d.status = 'posted' AND d.id_supplier IS NOT NULL AND d.currency IS NOT NULL AND d.currency <> ?`, [docIds, baseCur]);
		for (const d of fdocs) {
			const f = await advanceFactor(d, policyAt(Number(d.id_organization) || defOrg, dayOf(d.date_document)));
			if (f) advanced.set(Number(d.id), f);
		}
	}

	const st = new Map();
	const S = (m) => {
		const k = Number(m.id_warehouse);
		if (!st.has(k)) {
			const idOrg = Number(m.id_organization) || defOrg;
			st.set(k, { idOrg, method: policyAt(idOrg, dayOf(m.date_add)).inventory.method, qty: D(0), value: D(0), layers: [], last: null });
		}
		const s = st.get(k);
		// Метод за політикою на дату руху; зміна методу перетворює залишок
		const method = policyAt(s.idOrg, dayOf(m.date_add)).inventory.method;
		if (method !== s.method) {
			if (method === "fifo") s.layers = s.qty.sign() > 0 ? [{ id: Number(m.id), date: m.date_add, qty: s.qty, unit: s.value.div(s.qty, UNIT_DP) }] : [];
			else s.layers = [];
			s.method = method;
		}
		return s;
	};
	// Випуск із переробки: вартість матеріалів документа + послуги переробника, за частками продукції
	const produced = new Map();
	for (const id of new Set(moves.filter((m) => m.type === "processing_in" && m.ref_type === DOC_REF).map((m) => Number(m.ref_id)))) {
		const u = await outputUnit(id, idProduct, idVariant);
		if (u) produced.set(id, u);
	}
	const units = new Map(); // ref:type:склад → ціни нерозсторнованих рухів (для сторно)
	const outs = new Map(); // документ переміщення → вартість вибуття
	const sales = new Map(); // замовлення → вартість продажу
	const rows = [];
	const add = (map, k, q, v) => {
		const x = map.get(k) || { q: D(0), v: D(0) };
		map.set(k, { q: x.q.plus(q), v: x.v.plus(v) });
	};
	const unitOf = (x) => (x && x.q.sign() > 0 ? x.v.div(x.q, UNIT_DP) : null);

	// Переоцінки, проведені й не скасовані: рух без кількості задає нову ціну одиниці залишку
	const revalIds = [...new Set(moves.filter((m) => m.type === "revaluation").map((m) => Number(m.ref_id)))];
	const revals = new Set(revalIds.length ? (await pool.query(`SELECT id FROM ${T.doc} WHERE id IN (?) AND status = 'posted'`, [revalIds]))[0].map((r) => Number(r.id)) : []);
	for (const m of moves) {
		const s = S(m);
		const q = D(m.qty);
		if (m.type === "revaluation") {
			if (!revals.has(Number(m.ref_id)) || s.qty.sign() <= 0) continue;
			const unit = D(m.cost_price || 0);
			const before = s.value;
			// Партії FIFO змінюються пропорційно: співвідношення їх цін зберігається
			if (s.method === "fifo") {
				const target = s.qty.times(unit);
				for (const l of s.layers) l.unit = before.sign() > 0 ? l.unit.times(target).div(before, 12) : unit;
			}
			s.value = s.qty.times(unit).round(4);
			s.last = unit;
			rows.push([Number(m.id), s.idOrg, idProduct, idVariant, Number(m.id_warehouse), m.type, m.ref_type || null, Number(m.ref_id), m.date_add, "0", unit.round(UNIT_DP).toString(), s.value.minus(before).round(4).toString(), s.qty.toString(), s.value.toString(), s.method, 0]);
			continue;
		}
		if (q.isZero()) continue;
		const rev = String(m.comment || "").startsWith("REVERSAL");
		const ukey = `${m.ref_type}:${m.ref_id}:${m.type}:${m.id_warehouse}`;
		const orig = rev ? (units.get(ukey) || []).slice(-1)[0] || null : null;
		let unit = null;
		let amount;
		let est = 0;
		if (q.sign() > 0) {
			if (rev && orig) unit = orig;
			else if (m.type === "transfer_in" && m.ref_id) unit = unitOf(outs.get(`${m.ref_type}:${m.ref_id}`));
			else if (m.type === "return" && m.ref_type === "order") unit = unitOf(sales.get(Number(m.ref_id)));
			else if (m.type === "processing_in" && produced.has(Number(m.ref_id))) unit = produced.get(Number(m.ref_id));
			if (unit === null && m.cost_price != null && !rev) {
				unit = D(m.cost_price);
				if (m.type === "receipt" && m.ref_type === DOC_REF && advanced.has(Number(m.ref_id))) unit = unit.times(advanced.get(Number(m.ref_id)));
				if (m.type === "receipt" && m.ref_type === DOC_REF && landed.has(Number(m.ref_id))) unit = unit.plus(landed.get(Number(m.ref_id)));
			}
			if (unit === null) {
				unit = avgOf(s) || s.last || fallback || D(0);
				est = 1;
			}
			amount = q.times(unit).round(4);
			if (s.method === "fifo") {
				const deficit = s.qty.sign() < 0 ? s.qty.neg() : D(0);
				const cover = deficit.gt(q) ? q : deficit;
				const rest = q.minus(cover);
				if (rest.sign() > 0) s.layers.push({ id: Number(m.id), date: m.date_add, qty: rest, unit });
				s.qty = s.qty.plus(q);
				s.value = s.layers.reduce((a, l) => a.plus(l.qty.times(l.unit)), D(0)).round(4);
			} else {
				const nq = s.qty.plus(q);
				s.value = s.qty.sign() < 0 ? (nq.sign() > 0 ? nq.times(unit).round(4) : D(0)) : s.value.plus(amount);
				s.qty = nq;
			}
			if (!est) s.last = unit;
		} else {
			const need = q.neg();
			if (s.method === "fifo") {
				let left = need;
				let val = D(0);
				const take = (l) => {
					const t = l.qty.gt(left) ? left : l.qty;
					l.qty = l.qty.minus(t);
					left = left.minus(t);
					val = val.plus(t.times(l.unit));
				};
				if (rev && orig) {
					// сторно надходження — з шару того самого руху (якщо ще лишився), решта — за ціною руху
					const src = s.layers.find((l) => l.unit.eq(orig) && l.qty.sign() > 0);
					if (src) take(src);
					val = val.plus(left.times(orig));
					const rest = left;
					left = D(0);
					s.layers = s.layers.filter((l) => l.qty.sign() > 0);
					// решту кількості знімаємо з шарів FIFO, щоб кількість шарів збігалась із залишком
					let r = rest;
					for (const l of s.layers) {
						if (r.sign() <= 0) break;
						const t = l.qty.gt(r) ? r : l.qty;
						l.qty = l.qty.minus(t);
						r = r.minus(t);
					}
					unit = orig;
				} else {
					for (const l of s.layers) {
						if (left.sign() <= 0) break;
						take(l);
					}
					if (left.sign() > 0) {
						const u = s.last || fallback || D(0);
						val = val.plus(left.times(u));
						est = 1;
					}
					unit = val.div(need, UNIT_DP);
				}
				s.layers = s.layers.filter((l) => l.qty.sign() > 0);
				amount = val.round(4).neg();
				s.qty = s.qty.minus(need);
				s.value = s.layers.reduce((a, l) => a.plus(l.qty.times(l.unit)), D(0)).round(4);
			} else {
				if (rev && orig) unit = orig;
				else {
					unit = avgOf(s);
					if (unit === null) {
						unit = s.last || fallback || D(0);
						est = 1;
					}
				}
				let val;
				if (!rev && s.qty.sign() > 0 && need.gte(s.qty)) val = s.value.plus(need.minus(s.qty).times(unit));
				else val = need.times(unit);
				amount = val.round(4).neg();
				s.qty = s.qty.minus(need);
				s.value = s.qty.sign() > 0 ? s.value.plus(amount) : D(0);
				if (s.value.sign() < 0) s.value = D(0);
			}
			if (m.type === "transfer_out" && m.ref_id) add(outs, `${m.ref_type}:${m.ref_id}`, need, amount.neg());
			if (m.type === "sale" && m.ref_type === "order") add(sales, Number(m.ref_id), need, amount.neg());
		}
		if (!rev) units.set(ukey, [...(units.get(ukey) || []), unit]);
		rows.push([
			Number(m.id), s.idOrg, idProduct, idVariant, Number(m.id_warehouse), m.type, m.ref_type || null, m.ref_id == null ? null : Number(m.ref_id),
			m.date_add, q.toString(), unit.round(UNIT_DP).toString(), amount.toString(), s.qty.toString(), s.value.toString(), s.method, est,
		]);
	}

	// Запис: старі суми → нові; змінені документи і замовлення — у чергу проведень
	const conn = await pool.getConnection();
	const changed = new Map();
	try {
		await conn.beginTransaction();
		const [old] = await conn.query(`SELECT id_movement, ref_type, ref_id, amount FROM ${T.val} WHERE id_product = ? AND id_variant = ? FOR UPDATE`, [idProduct, idVariant]);
		const oldBy = new Map(old.map((o) => [Number(o.id_movement), o]));
		const mark = (rt, ri) => {
			if ((rt === DOC_REF || rt === "order") && ri) changed.set(`${rt}:${ri}`, { ref_type: rt, ref_id: Number(ri) });
		};
		for (const r of rows) {
			const o = oldBy.get(r[0]);
			if (!o || !D(o.amount).eq(r[11])) mark(r[6], r[7]);
			oldBy.delete(r[0]);
		}
		for (const o of oldBy.values()) mark(o.ref_type, o.ref_id);
		await conn.query(`DELETE FROM ${T.val} WHERE id_product = ? AND id_variant = ?`, [idProduct, idVariant]);
		for (let i = 0; i < rows.length; i += 1000)
			await conn.query(
				`INSERT INTO ${T.val} (id_movement, id_organization, id_product, id_variant, id_warehouse, type, ref_type, ref_id, date_move, qty, unit_cost, amount, qty_after, value_after, method, estimated) VALUES ?`,
				[rows.slice(i, i + 1000)]
			);
		await conn.query(`DELETE FROM ${T.lay} WHERE id_product = ? AND id_variant = ?`, [idProduct, idVariant]);
		const lays = [];
		for (const [wh, s] of st) if (s.method === "fifo") for (const l of s.layers) lays.push([idProduct, idVariant, wh, l.id, l.date, l.qty.toString(), l.unit.round(UNIT_DP).toString()]);
		for (let i = 0; i < lays.length; i += 1000) await conn.query(`INSERT INTO ${T.lay} (id_product, id_variant, id_warehouse, id_movement, date_in, qty_left, unit_cost) VALUES ?`, [lays.slice(i, i + 1000)]);
		// Змінилась вартість матеріалів у переробці — перерахувати продукцію цих документів
		const inputs = [...new Set(rows.filter((r) => r[5] === "processing_out" && changed.has(`${DOC_REF}:${r[7]}`)).map((r) => Number(r[7])))];
		if (inputs.length) {
			const [outs] = await conn.query(`SELECT DISTINCT id_product, id_variant FROM \`${P}products_stock_documents_items\` WHERE id_document IN (?) AND role = 'out'`, [inputs]);
			for (const o of outs) await markDirty(conn, o.id_product, o.id_variant);
		}
		const posting = require("./posting");
		for (const c of changed.values()) await posting.enqueue(conn, c.ref_type === DOC_REF ? "stock_doc" : "order", c.ref_id);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { moves: rows.length, changed: [...changed.values()] };
}

/** Крон: переоцінити товари з черги */
let busy = false;
async function processQueue(limit = 100) {
	if (busy) return { busy: true };
	busy = true;
	let done = 0;
	let failed = 0;
	try {
		const [rows] = await pool.query(`SELECT id_product, id_variant, seq FROM ${T.dirty} WHERE attempts < ? ORDER BY date_queued LIMIT ?`, [MAX_ATTEMPTS, Number(limit)]);
		for (const r of rows) {
			try {
				await valueItem(r.id_product, r.id_variant);
				await pool.query(`DELETE FROM ${T.dirty} WHERE id_product = ? AND id_variant = ? AND seq = ?`, [r.id_product, r.id_variant, r.seq]);
				done++;
			} catch (e) {
				failed++;
				logging.error("[inventory valuation]", r.id_product, r.id_variant, e);
				await pool.query(`UPDATE ${T.dirty} SET attempts = attempts + 1, error = ? WHERE id_product = ? AND id_variant = ? AND seq = ?`, [String(e.message || e).slice(0, 500), r.id_product, r.id_variant, r.seq]).catch(() => {});
			}
		}
		return { done, failed };
	} finally {
		busy = false;
	}
}
async function queueInfo() {
	const [[c]] = await pool.query(`SELECT SUM(attempts < ?) AS pending, SUM(attempts >= ?) AS failed FROM ${T.dirty}`, [MAX_ATTEMPTS, MAX_ATTEMPTS]);
	const [errors] = await pool.query(
		`SELECT d.id_product, d.id_variant, d.error, d.date_queued, p.sku FROM ${T.dirty} d LEFT JOIN \`${P}products\` p ON p.id = d.id_product WHERE d.attempts >= ? ORDER BY d.date_queued DESC LIMIT 50`,
		[MAX_ATTEMPTS]
	);
	return { pending: Number(c.pending) || 0, failed: Number(c.failed) || 0, errors: errors.map((e) => ({ ...e, id_product: Number(e.id_product), id_variant: Number(e.id_variant) })) };
}
async function retryErrors() {
	const [r] = await pool.query(`UPDATE ${T.dirty} SET attempts = 0, error = NULL WHERE attempts >= ?`, [MAX_ATTEMPTS]);
	return { retried: Number(r.affectedRows) || 0 };
}

/* ═══ Звіти ═══ */
const nameJoin = (idLang) => `LEFT JOIN \`${P}products_description\` pd ON pd.id_product = p.id AND pd.id_lang = ${Number(idLang) || 1}`;
const productName = "COALESCE(pd.name, p.sku, CONCAT('#', p.id))";

/** Залишки у вартісній оцінці на дату (останній рух кожного товару на складі до дати включно) */
async function balances(req, f, idLang) {
	await ready();
	const date = isDate(f.date) ? f.date : new Date().toISOString().slice(0, 10);
	const where = ["v.date_move < DATE_ADD(?, INTERVAL 1 DAY)"];
	const params = [date];
	if (f.id_organization) (assertOrg(req, f.id_organization), where.push("v.id_organization = ?"), params.push(Number(f.id_organization)));
	if (f.id_warehouse) (where.push("v.id_warehouse = ?"), params.push(Number(f.id_warehouse)));
	const oc = orgClause(req, "v.id_organization");
	const wc = scope.clause(req, "warehouses", "v.id_warehouse");
	const search = String(f.search || "").trim();
	const sw = search ? ` AND (p.sku LIKE ? OR pd.name LIKE ?)` : "";
	const sp = search ? [`%${search}%`, `%${search}%`] : [];
	const [rows] = await pool.query(
		`SELECT v.id_product, v.id_variant, v.id_warehouse, v.id_organization, v.qty_after, v.value_after, v.method, w.name AS warehouse, w.type AS wh_type, p.sku, ${productName} AS name,
		        (SELECT MAX(x.estimated) FROM ${T.val} x WHERE x.id_product = v.id_product AND x.id_variant = v.id_variant AND x.id_warehouse = v.id_warehouse AND x.date_move < DATE_ADD(?, INTERVAL 1 DAY)) AS estimated
		   FROM ${T.val} v
		   JOIN (SELECT id_product, id_variant, id_warehouse, MAX(id_movement) AS mid FROM ${T.val} WHERE ${where.join(" AND ").replace(/v\./g, "")} GROUP BY id_product, id_variant, id_warehouse) last
		     ON last.mid = v.id_movement
		   JOIN ${T.wh} w ON w.id = v.id_warehouse JOIN \`${P}products\` p ON p.id = v.id_product ${nameJoin(idLang)}
		  WHERE (v.qty_after <> 0 OR v.value_after <> 0)${oc.sql}${wc.sql}${sw}
		  ORDER BY w.name, name LIMIT 2000`,
		[date, ...params, ...oc.params, ...wc.params, ...sp]
	);
	let qty = D(0);
	let value = D(0);
	const out = rows.map((r) => {
		// Чужі товари — поза балансом і поза підсумком
		const foreign = require("./item-groups").isForeign(r.wh_type);
		if (!foreign) ((qty = qty.plus(r.qty_after)), (value = value.plus(r.value_after)));
		const q = D(r.qty_after);
		return {
			id_product: Number(r.id_product), id_variant: Number(r.id_variant), id_warehouse: Number(r.id_warehouse), warehouse: r.warehouse, transit: r.wh_type === "transit", foreign,
			sku: r.sku, name: r.name, qty: String(r.qty_after), value: String(r.value_after), unit: q.sign() > 0 ? D(r.value_after).div(q, 4).toString() : null, method: r.method, estimated: !!Number(r.estimated),
		};
	});
	return { date, rows: out, totals: { qty: qty.toString(), value: value.round(2).toString() }, limited: out.length >= 2000 };
}

/** Рухи з оцінкою */
async function movements(req, f, idLang) {
	await ready();
	const wc = scope.clause(req, "warehouses", "v.id_warehouse");
	const where = [`1 = 1${wc.sql}`];
	const params = [...wc.params];
	if (isDate(f.from)) (where.push("v.date_move >= ?"), params.push(f.from));
	if (isDate(f.to)) (where.push("v.date_move < DATE_ADD(?, INTERVAL 1 DAY)"), params.push(f.to));
	if (f.id_organization) (assertOrg(req, f.id_organization), where.push("v.id_organization = ?"), params.push(Number(f.id_organization)));
	if (f.id_warehouse) (where.push("v.id_warehouse = ?"), params.push(Number(f.id_warehouse)));
	if (f.id_product) (where.push("v.id_product = ?"), params.push(Number(f.id_product)));
	if (f.estimated) where.push("v.estimated = 1");
	const oc = orgClause(req, "v.id_organization");
	const search = String(f.search || "").trim();
	if (search) (where.push("(p.sku LIKE ? OR pd.name LIKE ?)"), params.push(`%${search}%`, `%${search}%`));
	const [rows] = await pool.query(
		`SELECT v.*, w.name AS warehouse, p.sku, ${productName} AS name, d.number AS doc_number, o.reference AS order_ref
		   FROM ${T.val} v JOIN ${T.wh} w ON w.id = v.id_warehouse JOIN \`${P}products\` p ON p.id = v.id_product ${nameJoin(idLang)}
		   LEFT JOIN ${T.doc} d ON v.ref_type = '${DOC_REF}' AND d.id = v.ref_id
		   LEFT JOIN \`${P}orders\` o ON v.ref_type = 'order' AND o.id = v.ref_id
		  WHERE ${where.join(" AND ")}${oc.sql} ORDER BY v.date_move DESC, v.id_movement DESC LIMIT 1000`,
		[...params, ...oc.params]
	);
	return {
		rows: rows.map((r) => ({
			id_movement: String(r.id_movement), date: r.date_move, id_product: Number(r.id_product), id_variant: Number(r.id_variant), sku: r.sku, name: r.name, warehouse: r.warehouse, type: r.type,
			ref_type: r.ref_type, ref_id: r.ref_id == null ? null : Number(r.ref_id), ref: r.doc_number || r.order_ref || (r.ref_id ? `#${r.ref_id}` : ""),
			qty: String(r.qty), unit: String(r.unit_cost), amount: String(r.amount), qty_after: String(r.qty_after), value_after: String(r.value_after), method: r.method, estimated: !!r.estimated,
		})),
		limited: rows.length >= 1000,
	};
}

/** Партії FIFO, що лишились */
async function layers(req, f, idLang) {
	await ready();
	const wc = scope.clause(req, "warehouses", "l.id_warehouse");
	const where = [`1 = 1${wc.sql}`];
	const params = [...wc.params];
	if (f.id_warehouse) (where.push("l.id_warehouse = ?"), params.push(Number(f.id_warehouse)));
	if (f.id_product) (where.push("l.id_product = ?"), params.push(Number(f.id_product)));
	const oc = orgClause(req, "COALESCE(w.id_organization, (SELECT id FROM " + T.org + " WHERE is_default = 1 LIMIT 1))");
	const [rows] = await pool.query(
		`SELECT l.*, w.name AS warehouse, p.sku, ${productName} AS name FROM ${T.lay} l JOIN ${T.wh} w ON w.id = l.id_warehouse JOIN \`${P}products\` p ON p.id = l.id_product ${nameJoin(idLang)}
		  WHERE ${where.join(" AND ")}${oc.sql} ORDER BY w.name, name, l.date_in LIMIT 2000`,
		[...params, ...oc.params]
	);
	return { rows: rows.map((r) => ({ id_product: Number(r.id_product), sku: r.sku, name: r.name, warehouse: r.warehouse, date: r.date_in, qty: String(r.qty_left), unit: String(r.unit_cost), value: D(r.qty_left).times(r.unit_cost).round(2).toString() })) };
}

/* ═══ Додаткові витрати ═══ */
async function landedList(req, f) {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	if (isDate(f.from)) (where.push("c.date_cost >= ?"), params.push(f.from));
	if (isDate(f.to)) (where.push("c.date_cost <= ?"), params.push(f.to));
	const oc = orgClause(req, "c.id_organization");
	const [rows] = await pool.query(
		`SELECT c.*, d.number AS doc_number, d.external_number, d.status AS doc_status, s.name AS supplier
		   FROM ${T.lc} c JOIN ${T.doc} d ON d.id = c.id_document LEFT JOIN \`${P}products_suppliers\` s ON s.id = c.id_supplier
		  WHERE ${where.join(" AND ")}${oc.sql} ORDER BY c.date_cost DESC, c.id DESC LIMIT 500`,
		[...params, ...oc.params]
	);
	return {
		rows: rows.map((r) => ({
			id: Number(r.id), id_document: Number(r.id_document), doc_number: r.doc_number, external_number: r.external_number, doc_status: r.doc_status, id_organization: Number(r.id_organization),
			id_customs: r.id_customs ? Number(r.id_customs) : null, date: ymd(r.date_cost), description: r.description, amount: String(r.amount), currency: r.currency, amount_base: String(r.amount_base), id_supplier: r.id_supplier ? Number(r.id_supplier) : null, supplier: r.supplier || "",
		})),
	};
}
/** Надходження для вибору (номер або номер постачальника) */
async function receipts(req, q) {
	await ready();
	const s = String(q || "").trim();
	const oc = orgClause(req, "COALESCE(w.id_organization, (SELECT id FROM " + T.org + " WHERE is_default = 1 LIMIT 1))");
	const [rows] = await pool.query(
		`SELECT d.id, d.number, d.external_number, d.date_document, d.id_supplier, s.name AS supplier FROM ${T.doc} d JOIN ${T.wh} w ON w.id = d.id_warehouse
		   LEFT JOIN \`${P}products_suppliers\` s ON s.id = d.id_supplier
		  WHERE d.type = 'receipt' AND d.status = 'posted'${s ? " AND (d.number LIKE ? OR d.external_number LIKE ?)" : ""}${oc.sql} ORDER BY d.date_document DESC, d.id DESC LIMIT 30`,
		[...(s ? [`%${s}%`, `%${s}%`] : []), ...oc.params]
	);
	return { rows: rows.map((r) => ({ id: Number(r.id), number: r.number, external_number: r.external_number, date: ymd(r.date_document), id_supplier: r.id_supplier ? Number(r.id_supplier) : null, supplier: r.supplier || "" })) };
}
async function saveLanded(req, b) {
	await ready();
	const [[doc]] = await pool.query(`SELECT d.*, w.id_organization AS wh_org FROM ${T.doc} d JOIN ${T.wh} w ON w.id = d.id_warehouse WHERE d.id = ?`, [Number(b.id_document)]);
	if (!doc || doc.type !== "receipt") throw httpErr(404, "inventory.e.document");
	if (doc.status !== "posted") throw httpErr(409, "inventory.e.not_posted");
	const idOrg = Number(doc.wh_org) || Number(await require("../organizations/organizations").defaultId());
	assertOrg(req, idOrg);
	if (!isDate(b.date)) throw httpErr(400, "inventory.e.date");
	const amount = String(b.amount == null ? "" : b.amount).replace(",", ".").trim();
	if (!money.isNumeric(amount) || D(amount).sign() <= 0) throw httpErr(400, "inventory.e.amount");
	const description = String(b.description || "").trim().slice(0, 255);
	if (!description) throw httpErr(400, "inventory.e.description");
	const cx = await require("../catalog/products/pricing").currencyCtx();
	const currency = String(b.currency || "").toUpperCase() || cx.base;
	if (!cx.has(currency)) throw httpErr(400, "inventory.e.currency");
	const amountBase = currency === cx.base ? D(amount).round(4).toString() : String(cx.plain(Number(amount), currency));
	const idSupplier = Number(b.id_supplier) || null;
	const vals = [Number(doc.id), idOrg, b.date, description, D(amount).round(4).toString(), currency, amountBase, idSupplier];
	let id = Number(b.id) || 0;
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		let oldDoc = null;
		if (id) {
			const [[cur]] = await conn.query(`SELECT * FROM ${T.lc} WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "inventory.e.not_found");
			assertOrg(req, cur.id_organization);
			if (cur.id_customs) throw httpErr(409, "inventory.e.customs_row");
			oldDoc = Number(cur.id_document);
			await conn.query(`UPDATE ${T.lc} SET id_document = ?, id_organization = ?, date_cost = ?, description = ?, amount = ?, currency = ?, amount_base = ?, id_supplier = ?, date_edit = NOW() WHERE id = ?`, [...vals, id]);
		} else {
			const [r] = await conn.query(
				`INSERT INTO ${T.lc} (id_document, id_organization, date_cost, description, amount, currency, amount_base, id_supplier, id_user, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
				[...vals, Number(req.user.userId || req.user.id) || null]
			);
			id = Number(r.insertId);
		}
		await markDocument(conn, doc.id);
		if (oldDoc && oldDoc !== Number(doc.id)) await markDocument(conn, oldDoc);
		await require("./posting").enqueue(conn, "landed_cost", id);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { id };
}
async function removeLanded(req, id) {
	await ready();
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[cur]] = await conn.query(`SELECT * FROM ${T.lc} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!cur) throw httpErr(404, "inventory.e.not_found");
		assertOrg(req, cur.id_organization);
		if (cur.id_customs) throw httpErr(409, "inventory.e.customs_row");
		await conn.query(`DELETE FROM ${T.lc} WHERE id = ?`, [cur.id]);
		await markDocument(conn, cur.id_document);
		await require("./posting").enqueue(conn, "landed_cost", cur.id);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return {};
}

/* ═══ Провайдери проведень (L5) ═══ */
/**
 * Собівартість замовлення: продаж і повернення окремо. Чистий розрахунок.
 *   vs      — оцінка рухів замовлення [{ id_product, id_variant, id_warehouse, type, qty, amount }]
 *   refunds — [{ id, items: [{ id_product, id_variant, qty }] }] — повернене на склад за документами повернення
 * Рух "return" належить документам повернення в їх порядку; решта (зміна замовлення) зменшує сам продаж.
 * → { sale: [{ id_product, id_warehouse, w }], refunds: Map(id → [{ id_product, id_warehouse, w }]) }
 */
function splitReturns(vs, refunds) {
	const sale = new Map();
	const back = new Map();
	for (const v of vs) {
		const k = `${Number(v.id_product)}:${Number(v.id_warehouse)}`;
		if (!sale.has(k)) sale.set(k, { id_product: Number(v.id_product), id_warehouse: Number(v.id_warehouse), w: D(0) });
		sale.get(k).w = sale.get(k).w.minus(v.amount);
		if (v.type !== "return" || D(v.qty).sign() <= 0) continue;
		const b = `${Number(v.id_product)}:${Number(v.id_variant) || 0}`;
		back.set(b, [...(back.get(b) || []), { k, id_product: Number(v.id_product), id_warehouse: Number(v.id_warehouse), qty: D(v.qty), amount: D(v.amount) }]);
	}
	const out = new Map();
	for (const r of refunds) {
		const rows = [];
		for (const it of r.items) {
			let left = D(it.qty || 0);
			for (const b of back.get(`${Number(it.id_product)}:${Number(it.id_variant) || 0}`) || []) {
				if (left.sign() <= 0) break;
				if (b.qty.sign() <= 0) continue;
				const take = b.qty.gt(left) ? left : b.qty;
				const a = take.eq(b.qty) ? b.amount : b.amount.times(take).div(b.qty, 12).round(4);
				b.qty = b.qty.minus(take);
				b.amount = b.amount.minus(a);
				left = left.minus(take);
				rows.push({ id_product: b.id_product, id_warehouse: b.id_warehouse, w: a });
				sale.get(b.k).w = sale.get(b.k).w.plus(a);
			}
		}
		out.set(Number(r.id), rows);
	}
	return { sale: [...sale.values()], refunds: out };
}
/** Собівартість продажу й повернень замовлення з оцінки (null — оцінки ще немає); чужі товари не враховуються */
async function orderCosts(idOrder, idOrg) {
	const [vs] = await pool.query(`SELECT id_product, id_variant, id_warehouse, type, qty, amount FROM ${T.val} WHERE ref_type = 'order' AND ref_id = ? ORDER BY id_movement`, [Number(idOrder)]);
	if (!vs.length) return null;
	const wh = await require("./item-groups").warehouseAccounts(idOrg, vs.map((v) => v.id_warehouse));
	const accOf = (id) => wh.get(Number(id)) || {};
	const [rows] = await pool.query(`SELECT id, items, restock FROM \`${P}orders_refunds\` WHERE id_order = ? AND amount > 0 ORDER BY id`, [Number(idOrder)]);
	const parse = (v) => (Array.isArray(v) ? v : JSON.parse(v || "[]") || []);
	const refunds = rows.map((r) => ({ id: Number(r.id), items: Number(r.restock) ? parse(r.items).filter((i) => i.id_product && i.restock !== false) : [] }));
	// Комплект, що списується складовими, повертається теж складовими
	const ids = [...new Set(refunds.flatMap((r) => r.items.map((i) => Number(i.id_product))))];
	const [parts] = ids.length ? await pool.query(`SELECT b.id_bundle, b.id_product, b.id_variant, b.qty FROM \`${P}products_bundle_items\` b JOIN \`${P}products\` p ON p.id = b.id_bundle WHERE b.id_bundle IN (?) AND b.is_optional = 0 AND p.type = 'bundle' AND p.pack_stock_mode = 'components'`, [ids]) : [[]];
	for (const r of refunds)
		r.items = r.items.flatMap((i) => {
			const own = parts.filter((b) => Number(b.id_bundle) === Number(i.id_product));
			return own.length ? own.map((b) => ({ id_product: b.id_product, id_variant: b.id_variant, qty: D(b.qty).times(i.qty || 0).toString() })) : [i];
		});
	const s = splitReturns(vs.filter((v) => !accOf(v.id_warehouse).foreign), refunds);
	const shape = (list) => ({ total: list.reduce((a, x) => a.plus(x.w), D(0)).round(4).toString(), items: list.map((x) => ({ id_product: x.id_product, acc: accOf(x.id_warehouse).stock || "", w: x.w.sign() > 0 ? x.w.toString() : "0" })) });
	return { sale: shape(s.sale), refunds: new Map([...s.refunds].map(([id, list]) => [id, shape(list)])) };
}

/** Рух чужих товарів поза балансом: [{ account, supplier, warehouse, in, out }] за складами (vs — оцінка рухів документа) */
function foreignBy(vs, wh) {
	const m = new Map();
	for (const v of vs) {
		const w = wh.get(Number(v.id_warehouse));
		if (!w || !w.foreign) continue;
		const x = m.get(Number(v.id_warehouse)) || { account: w.off, supplier: w.supplier, warehouse: Number(v.id_warehouse), in: D(0), out: D(0) };
		const a = D(v.amount);
		if (a.sign() > 0) x.in = x.in.plus(a);
		else x.out = x.out.minus(a);
		m.set(Number(v.id_warehouse), x);
	}
	return [...m.values()].map((x) => ({ ...x, in: x.in.round(4).toString(), out: x.out.round(4).toString() }));
}
/** Документ поза балансом: рух чужих товарів замовленням або складським документом */
async function foreignDoc(refType, id, idOrg, head, prefix = "") {
	const [vs] = await pool.query(`SELECT amount, id_warehouse FROM ${T.val} WHERE ref_type = ? AND ref_id = ?`, [refType, Number(id)]);
	const by = foreignBy(vs, await require("./item-groups").warehouseAccounts(idOrg, vs.map((v) => v.id_warehouse)));
	return by.length ? { doc_type: "stock_foreign", ref: `${prefix}${id}`, id_organization: idOrg, date: head.date, date_doc: head.date, description: head.number, vars: { doc: { id: Number(id), number: head.number, by } } } : null;
}

/** Суми складського документа за рахунками груп: [{ acc_stock, …, amount, surplus, shortage }] */
async function stockBy(idOrg, vs, sign = 1) {
	const wh = await require("./item-groups").warehouseAccounts(idOrg, vs.map((v) => v.id_warehouse));
	const items = vs.map((v) => {
		const a = D(v.amount);
		return { id_product: Number(v.id_product), acc: (wh.get(Number(v.id_warehouse)) || {}).stock || "", amount: a.times(sign).toString(), surplus: a.sign() > 0 ? a.toString() : "0", shortage: a.sign() < 0 ? a.neg().toString() : "0" };
	});
	return require("./item-groups").split(idOrg, items, ["amount", "surplus", "shortage"]);
}

/** Переміщення: рахунки відправника (acc_from) й отримувача (acc_to) різні для складів на комісії і в переробці */
async function transferBy(idOrg, vs, idFrom, idTo) {
	const wh = await require("./item-groups").warehouseAccounts(idOrg, [idFrom, idTo]);
	const own = (id) => (wh.get(Number(id)) || {}).stock || "";
	const by = await stockBy(idOrg, vs.map((v) => ({ ...v, id_warehouse: null })));
	return by.map((x) => ({ ...x, acc_from: own(idFrom) || x.acc_stock, acc_to: own(idTo) || x.acc_stock }));
}

/** Переробка: матеріали й послуги → продукція; суми матеріалів і послуг дорівнюють вартості продукції */
async function processingDoc(d, vs) {
	const idOrg = Number(d.id_organization) || Number(await require("../organizations/organizations").defaultId());
	const inputs = await stockBy(idOrg, vs.filter((v) => v.type === "processing_out"), -1);
	const outputs = await stockBy(idOrg, vs.filter((v) => v.type === "processing_in"));
	const total = inputs.reduce((a, x) => a.plus(D(x.amount).round(2)), D(0)).plus(D(d.fee_amount || 0).round(2));
	const parts = require("./item-groups").allocate(total.toString(), outputs.map((x) => x.amount));
	const doc = {
		id: Number(d.id), number: d.number, type: d.type, warehouse: Number(d.id_warehouse), warehouse_to: Number(d.id_warehouse_to) || null, supplier: Number(d.id_supplier) || null, fee: String(d.fee_amount || 0),
		inputs, outputs: outputs.map((x, i) => ({ ...x, amount: parts[i] })),
	};
	return [{ doc_type: "stock_processing", ref: String(d.id), id_organization: idOrg, date: ymd(d.date_document), date_doc: ymd(d.date_document), description: [d.number, d.external_number].filter(Boolean).join(" · "), vars: { doc } }];
}

function registerProviders() {
	const posting = require("./posting");
	const { isForeign } = require("./item-groups");
	posting.registerProvider("stock_doc", {
		docTypes: ["stock_receipt", "stock_return", "stock_writeoff", "stock_supplier_return", "stock_transfer", "stock_inventory", "stock_adjustment", "stock_assembly", "stock_disassembly", "stock_revaluation", "stock_issue", "stock_processing", "stock_foreign"],
		async load(id) {
			const [[d]] = await pool.query(
				`SELECT d.*, w.id_organization, w.type AS wh_type, w2.type AS wh_to_type FROM ${T.doc} d JOIN ${T.wh} w ON w.id = d.id_warehouse LEFT JOIN ${T.wh} w2 ON w2.id = d.id_warehouse_to WHERE d.id = ?`,
				[Number(id)]
			);
			if (!d || (d.status !== "posted" && d.status !== "in_transit")) return [];
			const [[pending]] = await pool.query(`SELECT 1 AS x FROM ${T.dirty} x JOIN ${T.mv} m ON m.id_product = x.id_product AND m.id_variant = x.id_variant WHERE m.ref_type = ? AND m.ref_id = ? AND x.attempts < ? LIMIT 1`, [DOC_REF, d.id, MAX_ATTEMPTS]);
			if (pending) throw new Error("inventory valuation pending");
			let [vs] = await pool.query(`SELECT type, amount, id_warehouse, id_product FROM ${T.val} WHERE ref_type = ? AND ref_id = ?`, [DOC_REF, d.id]);
			// Надходження проводиться без додаткових витрат: вони мають власні документи (landed_cost)
			if (d.type === "receipt") vs = withoutLanded(vs, await landedByProduct(d, Number(d.id_organization) || Number(await require("../organizations/organizations").defaultId())));
			// Чужі товари (комісія, зберігання, сировина замовника) — лише поза балансом
			if (isForeign(d.wh_type)) {
				const org = Number(d.id_organization) || Number(await require("../organizations/organizations").defaultId());
				const f = await foreignDoc(DOC_REF, d.id, org, { date: ymd(d.date_document), number: [d.number, d.external_number].filter(Boolean).join(" · ") });
				return f ? [f] : [];
			}
			if (d.type === "processing") return processingDoc(d, vs);
			// Переміщення через транзит (D8): дві операції — відвантаження (склад → у дорозі) і отримання (у дорозі → склад)
			if (d.type === "transfer" && d.id_warehouse_transit) {
				const idOrg = Number(d.id_organization) || Number(await require("../organizations/organizations").defaultId());
				const inTo = (wh) => vs.filter((v) => v.type === "transfer_in" && Number(v.id_warehouse) === Number(wh));
				const legIn = (wh) => inTo(wh).reduce((a, v) => a.plus(D(v.amount)), D(0));
				const base = { id: Number(d.id), number: d.number, type: d.type, external_number: d.external_number || "", currency: d.currency || "", supplier: null, surplus: "0", shortage: "0" };
				const desc = [d.number, d.external_number].filter(Boolean).join(" · ");
				const out = [{
					doc_type: "stock_transfer", ref: String(d.id), id_organization: idOrg, date: ymd(d.date_document), date_doc: ymd(d.date_document), description: desc,
					vars: { doc: { ...base, warehouse: Number(d.id_warehouse), warehouse_to: Number(d.id_warehouse_transit), amount: legIn(d.id_warehouse_transit).round(4).toString(), by: await transferBy(idOrg, inTo(d.id_warehouse_transit), d.id_warehouse, d.id_warehouse_transit), transit: false, from_transit: d.wh_type === "transit", to_transit: true } },
				}];
				if (d.status === "posted" && d.date_received) {
					const dr = ymd(d.date_received);
					out.push({
						doc_type: "stock_transfer", ref: `${d.id}:received`, id_organization: idOrg, date: dr, date_doc: dr, description: desc,
						vars: { doc: { ...base, warehouse: Number(d.id_warehouse_transit), warehouse_to: Number(d.id_warehouse_to), amount: legIn(d.id_warehouse_to).round(4).toString(), by: await transferBy(idOrg, inTo(d.id_warehouse_to), d.id_warehouse_transit, d.id_warehouse_to), transit: true, from_transit: true, to_transit: d.wh_to_type === "transit" } },
					});
				}
				return out;
			}
			let amount = D(0);
			let surplus = D(0);
			let shortage = D(0);
			for (const v of vs) {
				const a = D(v.amount);
				if (d.type === "transfer") {
					if (v.type === "transfer_in") amount = amount.plus(a);
				} else amount = amount.plus(a);
				if (a.sign() > 0) surplus = surplus.plus(a);
				else shortage = shortage.minus(a);
			}
			if (["writeoff", "supplier_return", "issue"].includes(d.type)) amount = amount.neg();
			// Повернення постачальнику: сума за цінами рядків (зменшення боргу) у валюті документа
			let returnTotal = "0";
			const baseCur = await require("../orders/currency").getBase();
			const foreign = !!d.currency && d.currency !== baseCur && ["receipt", "supplier_return"].includes(d.type) && !!d.id_supplier;
			let docRate = "1";
			if (foreign && d.type === "receipt") {
				const r = await receiptRate(d.id);
				if (r) docRate = amount.sign() > 0 ? amount.div(r.total, 10).toString() : r.rate.toString();
			}
			if (d.type === "supplier_return") {
				const [[t]] = await pool.query(`SELECT SUM(qty * COALESCE(cost_price, 0)) AS s FROM \`${P}products_stock_documents_items\` WHERE id_document = ?`, [d.id]);
				let total = D(t.s || 0);
				// Валюта документа ≠ базова — за курсом на дату документа (немає курсу — помилка проведення, як і в інших джерелах)
				const r = d.currency ? await require("../finance/rates").rateOn(d.currency, ymd(d.date_document)) : null;
				if (d.currency && !r) throw new Error(`no rate ${d.currency} ${ymd(d.date_document)}`);
				if (r) ((total = total.times(r.rate)), foreign && (docRate = r.rate.toString()));
				returnTotal = total.round(4).toString();
			}
			const idOrg = Number(d.id_organization) || Number(await require("../organizations/organizations").defaultId());
			const doc = {
				id: Number(d.id), number: d.number, type: d.type, external_number: d.external_number || "", currency: d.currency || "", foreign, rate: docRate,
				warehouse: Number(d.id_warehouse), warehouse_to: Number(d.id_warehouse_to) || null, supplier: Number(d.id_supplier) || null,
				department: Number(d.id_department) || null, employee: Number(d.id_employee) || null, purpose: d.purpose || "",
				amount: amount.round(4).toString(), surplus: surplus.round(4).toString(), shortage: shortage.round(4).toString(), return_total: returnTotal,
				transit: d.wh_type === "transit", from_transit: d.wh_type === "transit", to_transit: d.wh_to_type === "transit",
			};
			const outflow = ["writeoff", "supplier_return", "issue"].includes(d.type);
			doc.by = d.type === "transfer" ? await transferBy(idOrg, vs.filter((v) => v.type === "transfer_in"), d.id_warehouse, d.id_warehouse_to) : await stockBy(idOrg, vs, outflow ? -1 : 1);
			// Комплектація: рахунок комплекту (main_stock) і складові; спільна частина приходу й вибуття — за рядками
			doc.main_stock = "";
			if (["assembly", "disassembly"].includes(d.type) && doc.by.length) {
				const [main, part] = d.type === "assembly" ? ["surplus", "shortage"] : ["shortage", "surplus"];
				doc.main_stock = doc.by.reduce((a, x) => (D(x[main]).gt(a[main]) ? x : a), doc.by[0]).acc_stock;
				const both = surplus.gt(shortage) ? shortage : surplus;
				const m = require("./item-groups").allocate(both.toString(), doc.by.map((x) => x[part]));
				doc.by = doc.by.map((x, i) => ({ ...x, matched: D(x[part]).isZero() ? "0" : m[i] }));
			}
			return [{ doc_type: `stock_${d.type}`, ref: String(d.id), id_organization: idOrg, date: ymd(d.date_document), date_doc: ymd(d.date_document), description: [d.number, d.external_number].filter(Boolean).join(" · "), vars: { doc } }];
		},
		async list(from, to, idOrg) {
			const [rows] = await pool.query(
				`SELECT d.id FROM ${T.doc} d JOIN ${T.wh} w ON w.id = d.id_warehouse WHERE d.date_document >= ? AND d.date_document <= ?${idOrg ? " AND w.id_organization = ?" : ""}`,
				idOrg ? [from, to, idOrg] : [from, to]
			);
			return rows.map((r) => Number(r.id));
		},
	});
	posting.registerProvider("landed_cost", {
		docTypes: ["stock_landed_cost"],
		async load(id) {
			const [[c]] = await pool.query(
				`SELECT c.*, d.number, d.status, d.date_document, d.id_warehouse, d.id_supplier AS doc_supplier, w.type AS wh_type FROM ${T.lc} c JOIN ${T.doc} d ON d.id = c.id_document JOIN ${T.wh} w ON w.id = d.id_warehouse WHERE c.id = ?`,
				[Number(id)]
			);
			if (!c || c.status !== "posted") return [];
			const cost = {
				id: Number(c.id), document: Number(c.id_document), number: c.number, description: c.description, amount: String(c.amount), currency: c.currency, amount_base: String(c.amount_base),
				foreign: !!c.currency && c.currency !== (await require("../orders/currency").getBase()), rate: D(c.amount).sign() > 0 ? D(c.amount_base).div(c.amount, 10).toString() : "1",
				customs: !!c.id_customs, supplier: Number(c.id_supplier || c.doc_supplier) || null, warehouse: Number(c.id_warehouse), transit: c.wh_type === "transit",
			};
			const pol = await require("./policies").at(c.id_organization, ymd(c.date_document));
			const shares = await landedShares(c.id_document, pol.settings.inventory.allocation);
			cost.by = await require("./item-groups").spread(c.id_organization, shares.map((x) => ({ id_product: x.id_product, w: x.share.toString() })), { amount: cost.amount_base });
			return [{ doc_type: "stock_landed_cost", ref: String(c.id), id_organization: Number(c.id_organization), date: ymd(c.date_cost), date_doc: ymd(c.date_cost), description: `${c.number} · ${c.description}`, vars: { cost } }];
		},
		async list(from, to, idOrg) {
			const [rows] = await pool.query(`SELECT id FROM ${T.lc} WHERE date_cost >= ? AND date_cost <= ?${idOrg ? " AND id_organization = ?" : ""}`, idOrg ? [from, to, idOrg] : [from, to]);
			return rows.map((r) => Number(r.id));
		},
	});
}
registerProviders();

module.exports = {
	ready, markDirty, markDocument, markAll, policies, valueItem, processQueue, queueInfo, retryErrors,
	balances, movements, layers, landedList, receipts, saveLanded, removeLanded, orderCosts, splitReturns, landedShares, withoutLanded, outputShares, foreignBy, foreignDoc, assertOrg, orgClause,
};
