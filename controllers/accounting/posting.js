"use strict";

/**
 * Правила проведення і posting service (етап L5 облікового ядра).
 *
 *   <prefix>accounting_posting_rules  — правило: план рахунків, вид документа (doc_type), код, версія (is_current — діюча;
 *                                       зміна = нова версія, стара лишається для історії), умова (формула), діє з / по,
 *                                       рядки [{ dt, ct, amount, currency?, amount_cur?, qty?, dt_dims, ct_dims, comment }]:
 *                                       dt / ct — код рахунку або формула з "=", решта — формули (helpers/formula + param())
 *   <prefix>accounting_outbox         — черга "документ змінився": source_type × source_id → pending / done / skipped / error
 *                                       (одна позиція на документ: обробка завжди бере поточний стан документа)
 *
 * Документи-джерела (провайдери): load(id) → [{ doc_type, ref, id_organization, date, date_doc, description, vars }].
 *   order            → order_sale (визнання продажу, як у взаєморозрахунках), order_refund (кожне повернення);
 *                      податки рядків — податковим рушієм (L6, змінні order.engine_tax / engine_base) і в податковий регістр
 *   money_operation  → money_receipt / money_payment / money_transfer / money_fee (проведені, не анульовані)
 *   stock_doc        → stock_receipt / stock_return / stock_writeoff / stock_transfer / stock_inventory / stock_adjustment (L8, inventory.js)
 *   landed_cost      → stock_landed_cost — додаткові витрати на надходження (L8)
 *   fa_asset / fa_event / fa_run → fa_in_service; fa_improvement, fa_revaluation, fa_impairment, fa_transfer, fa_disposal;
 *                      fa_depreciation — основні засоби і НМА (L9, assets.js)
 * Собівартість продажу замовлення (order.cogs) — з вартісної оцінки складу (L8), якщо рухи оцінені, інакше з позицій.
 * Модулі додають свої: posting.registerProvider(sourceType, { docTypes, load, list(from, to, idOrg) }).
 *
 * Обробка документа: для кожного doc — правила плану основної книги організації (doc_type, дата, умова) → рядки →
 * journal.post з source_ref "<doc_type>:<ref>". Якщо проведення вже є і відбиток (fingerprint) той самий — нічого;
 * інший — сторно старого і нове проведення; документа більше немає (скасовано, анульовано) — сторно.
 * Сторно — датою старого проведення, якщо його період відкритий, інакше датою документа (або сьогодні).
 *
 * Події ставлять у чергу: settlements.syncOrder / syncMoneyOp (у транзакції документа). Обробка — щохвилини
 * (cluster.schedule, лідер), до 200 документів, помилки — до 5 спроб з паузою.
 *
 * Перепроведення за період (startRepost): задача <prefix>accounting_repost — ведучий процес збирає документи провайдерів,
 * ставить їх у чергу з позначкою задачі й обробляє підряд (до 50 с на хвилину); хід видно на сторінці, кінець — сповіщення.
 * Черга обробляється під блокуванням MySQL — одночасно лише одним процесом.
 *
 * Проведення з минулого, від якого залежать закриття або звіти, фіксує controllers/accounting/impact.js.
 *
 * Право accounting.rules: view — правила, черга, перевірка; add / edit — правила, перепроведення; delete — видалення правил.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");
const formula = require("../../helpers/formula");

const P = config.get("configDatabase").prefix;
const T = {
	r: `\`${P}accounting_posting_rules\``,
	q: `\`${P}accounting_outbox\``,
	rp: `\`${P}accounting_repost\``,
	j: `\`${P}accounting_journal\``,
	e: `\`${P}accounting_entries\``,
	led: `\`${P}accounting_ledgers\``,
	ch: `\`${P}accounting_charts\``,
	org: `\`${P}organizations\``,
	op: `\`${P}accounting_opening\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const CODE_RE = /^[a-z][a-z0-9_.]{1,63}$/;
const SYSTEM_REQ = { user: { userId: null, id: null, organizations: null }, __system: true };
const MAX_ATTEMPTS = 5;

/* ═══ Права ═══ */
const PAGE = "accounting.rules";
const PAGE_NAMES = { en: "Posting rules", uk: "Правила проведення", de: "Buchungsregeln", es: "Reglas de contabilización", fr: "Règles de comptabilisation", it: "Regole di contabilizzazione", pl: "Reguły księgowania", nl: "Boekingsregels", pt: "Regras de contabilização", ja: "仕訳ルール", ko: "분개 규칙", zh: "过账规则" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./journal").ready();
			await require("./opening").ready();
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 5)`, [PAGE, parent ? parent.id : null]);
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

/* ═══ Провайдери документів ═══ */
const PROVIDERS = new Map();
function registerProvider(sourceType, p) {
	if (!/^[a-z][a-z0-9_]{1,31}$/.test(sourceType) || typeof p.load !== "function") throw new Error("Bad posting provider " + sourceType);
	PROVIDERS.set(sourceType, p);
}
const docTypes = () => [...PROVIDERS.entries()].flatMap(([s, p]) => (p.docTypes || []).map((d) => ({ source_type: s, doc_type: d })));

/** Замовлення: продаж (на дату визнання, як у взаєморозрахунках) і повернення */
registerProvider("order", {
	docTypes: ["order_sale", "order_refund"],
	async load(id) {
		const s = await require("../finance/settlements").getSettings();
		const [[o]] = await pool.query(
			`SELECT o.*, DATE(COALESCE(o.date_order, o.date_add)) AS d_order,
			        (SELECT DATE(MIN(h.date_add)) FROM \`${P}orders_status_history\` h JOIN \`${P}orders_status\` st ON st.id = h.id_status WHERE h.id_order = o.id AND st.shipped = 1) AS d_shipped,
			        (SELECT SUM(i.quantity * i.cost_price) FROM \`${P}orders_items\` i WHERE i.id_order = o.id AND i.cost_price IS NOT NULL) AS cogs,
			        (SELECT SUM(f.amount) FROM \`${P}orders_fees\` f WHERE f.id_order = o.id) AS fees
			   FROM \`${P}orders\` o WHERE o.id = ?`,
			[Number(id)]
		);
		if (!o || o.deleted_at || Number(o.is_canceled) || !o.id_organization) return [];
		const accrue = s.accrual_on === "created" || Number(o.is_shipped);
		if (!accrue) return [];
		let k = money.D(o.total).sign() > 0 && money.D(o.total_base).sign() > 0 ? money.D(o.total_base).div(o.total, 10) : money.D(o.currency_rate || 1);
		// Валютний аванс покупця: оплачена ним частина продажу визнається за курсом на дату авансу
		const foreign = o.currency_iso !== (await require("../orders/currency").getBase());
		if (foreign) {
			const fx = require("../finance/fx-advances");
			const day = ymd(s.accrual_on === "shipped" ? o.d_shipped || o.d_order : o.d_order);
			if (fx.active(await require("./policies").at(o.id_organization, day))) k = fx.blend(await fx.coverOf("order", o.id), k);
		}
		const base = (v) => money.D(v || 0).times(k).round(4).toString();
		const net = money.D(o.total).minus(o.total_tax || 0);
		const order = {
			id: Number(o.id),
			reference: o.reference || `#${o.id}`,
			currency: o.currency_iso,
			rate: k.toString(),
			foreign,
			total: String(o.total),
			tax: String(o.total_tax || 0),
			net: net.toString(),
			shipping: String(o.total_shipping || 0),
			total_base: base(o.total),
			tax_base: base(o.total_tax),
			net_base: base(net),
			fees_base: base(o.fees),
			cogs: String(o.cogs || 0),
			cogs_source: "items",
			client: Number(o.id_client_org || o.id_client) || null,
			contract: Number(o.id_contract) || null,
			warehouse: Number(o.id_warehouse) || null,
			channel: o.source_channel || "",
			manager: Number(o.id_user) || null,
		};
		// Собівартість продажу — з вартісної оцінки складу (L8), якщо рухи вже оцінені; інакше — з позицій замовлення
		const costs = await require("./inventory").orderCosts(o.id, o.id_organization);
		const valued = costs && costs.sale.total;
		// Чужі товари (комісія, зберігання) собівартості не мають — їх рух іде поза балансом
		const orderWh = (await require("./item-groups").warehouseAccounts(o.id_organization, [o.id_warehouse])).get(Number(o.id_warehouse)) || {};
		if (valued === null && orderWh.foreign) order.cogs = "0";
		if (valued !== null) ((order.cogs = valued), (order.cogs_source = "valuation"));
		const date = ymd(s.accrual_on === "shipped" ? o.d_shipped || o.d_order : o.d_order);
		// Податки за рушієм (L6): рядки замовлення з податковими класами товарів, доставка — класом за замовчуванням
		// Частка послуг і робіт (тип номенклатури service / work, доставка) — для окремого рахунку доходу від послуг
		const SERVICE_TYPES = ["service", "work"];
		const [svcRows] = await pool.query(
			`SELECT i.id, i.id_product, i.total, i.quantity * COALESCE(i.cost_price, 0) AS cost, p.accounting_type FROM \`${P}orders_items\` i LEFT JOIN \`${P}products\` p ON p.id = i.id_product WHERE i.id_order = ?`,
			[o.id]
		);
		let allSum = money.D(o.total_shipping || 0);
		let svcSum = money.D(o.total_shipping || 0);
		for (const r of svcRows) {
			allSum = allSum.plus(r.total || 0);
			if (SERVICE_TYPES.includes(r.accounting_type)) svcSum = svcSum.plus(r.total || 0);
		}
		const svcShare = allSum.sign() > 0 ? svcSum.div(allSum, 10) : money.D(0);
		order.net_services_base = money.D(order.net_base).times(svcShare).round(4).toString();
		order.tax_services_base = money.D(order.tax_base).times(svcShare).round(4).toString();
		// Дохід і собівартість за рахунками груп номенклатури (controllers/accounting/item-groups.js)
		const groups = require("./item-groups");
		const goods = svcRows.filter((r) => !SERVICE_TYPES.includes(r.accounting_type));
		order.goods_by = await groups.spread(o.id_organization, goods.map((r) => ({ id_product: r.id_product, w: r.total || 0 })), {
			net: money.D(order.net_base).minus(order.net_services_base).round(4).toString(),
			tax: money.D(order.tax_base).minus(order.tax_services_base).round(4).toString(),
		});
		const valuedBy = costs && costs.sale.items;
		order.cogs_by = await groups.spread(o.id_organization, valuedBy || goods.map((r) => ({ id_product: r.id_product, acc: orderWh.stock || "", w: r.cost })), { amount: order.cogs });
		let calc = null;
		const party = { type: "client", id: order.client, country: "", kind: o.id_client_org ? "business" : "person" };
		try {
			if (order.client) {
				const [[c]] = await pool.query(`SELECT country FROM \`${P}clients\` WHERE id = ?`, [order.client]);
				party.country = c && c.country ? String(c.country).toUpperCase() : "";
			}
			const [items] = await pool.query(
				`SELECT i.id, i.total, i.quantity, tc.code AS tax_class FROM \`${P}orders_items\` i LEFT JOIN \`${P}products\` p ON p.id = i.id_product
				   LEFT JOIN \`${P}products_tax_classes\` tc ON tc.id = p.id_tax_class WHERE i.id_order = ?`,
				[o.id]
			);
			const [[def]] = await pool.query(`SELECT code FROM \`${P}products_tax_classes\` WHERE is_default = 1 LIMIT 1`).catch(() => [[null]]);
			const lines = items.map((i) => ({ key: `i${i.id}`, amount: String(i.total), qty: String(i.quantity), tax_class: i.tax_class || (def ? def.code : "") }));
			if (Number(o.total_shipping)) lines.push({ key: "shipping", amount: String(o.total_shipping), qty: "1", tax_class: def ? def.code : "" });
			if (lines.length) calc = await require("./tax").calculate({ id_organization: Number(o.id_organization), direction: "sale", date, currency: o.currency_iso, prices_include_tax: false, party, lines });
		} catch (e) {
			calc = null;
		}
		order.engine_tax = calc ? money.D(calc.totals.tax).times(k).round(4).toString() : "0";
		order.engine_base = calc ? money.D(calc.totals.base).times(k).round(4).toString() : order.net_base;
		const docs = [{ doc_type: "order_sale", ref: String(o.id), id_organization: Number(o.id_organization), date, date_doc: ymd(o.d_order), description: order.reference, vars: { order }, tax: calc ? { direction: "output", calc, party, currency: o.currency_iso, k: k.toString(), sign: 1 } : null }];
		const off = await require("./inventory").foreignDoc("order", o.id, Number(o.id_organization), { date, number: order.reference }, "order.");
		if (off) docs.push(off);
		const [refunds] = await pool.query(`SELECT id, number, amount, amount_base, DATE(date_add) AS d FROM \`${P}orders_refunds\` WHERE id_order = ? AND amount > 0`, [o.id]);
		for (const r of refunds) {
			const share = money.D(o.total).sign() > 0 ? net.div(o.total, 10) : money.D(1);
			const gross = !foreign && money.D(r.amount_base).sign() > 0 ? money.D(r.amount_base) : money.D(r.amount).times(k);
			const [[c]] = await pool.query(
				`SELECT SUM(ri.quantity * oi.cost_price) AS cogs FROM \`${P}orders_refunds_items\` ri JOIN \`${P}orders_items\` oi ON oi.id = ri.id_order_item WHERE ri.id_refund = ? AND oi.cost_price IS NOT NULL`,
				[r.id]
			);
			// Частка послуг у поверненні: за позиціями повернення (вартість рядків замовлення), без позицій — як у замовленні
			const [ri] = await pool.query(
				`SELECT ri.quantity, oi.id_product, ri.quantity * COALESCE(oi.cost_price, 0) AS cost, oi.total, oi.quantity AS oq, p.accounting_type FROM \`${P}orders_refunds_items\` ri JOIN \`${P}orders_items\` oi ON oi.id = ri.id_order_item
				   LEFT JOIN \`${P}products\` p ON p.id = oi.id_product WHERE ri.id_refund = ?`,
				[r.id]
			);
			let rAll = money.D(0);
			let rSvc = money.D(0);
			for (const x of ri) {
				const v = money.D(x.oq).sign() > 0 ? money.D(x.total || 0).times(x.quantity || 0).div(x.oq, 10) : money.D(0);
				rAll = rAll.plus(v);
				if (SERVICE_TYPES.includes(x.accounting_type)) rSvc = rSvc.plus(v);
			}
			const rShare = rAll.sign() > 0 ? rSvc.div(rAll, 10) : svcShare;
			const rNet = gross.times(share).round(4);
			const rTax = gross.minus(gross.times(share)).round(4);
			const refund = {
				id: Number(r.id),
				number: r.number || order.reference,
				amount: String(r.amount),
				amount_base: gross.round(4).toString(),
				net_base: rNet.toString(),
				tax_base: rTax.toString(),
				net_services_base: rNet.times(rShare).round(4).toString(),
				tax_services_base: rTax.times(rShare).round(4).toString(),
				cogs: orderWh.foreign ? "0" : String((c && c.cogs) || 0),
			};
			// Повернене на склад — за вартістю, з якою товар списали; брак і повернення без складу собівартості не змінюють
			const back = costs && (costs.refunds.get(Number(r.id)) || { total: "0", items: [] });
			if (back) refund.cogs = back.total;
			refund.cogs_by = await groups.spread(o.id_organization, back ? back.items : ri.map((x) => ({ id_product: x.id_product, acc: orderWh.stock || "", w: x.cost })), { amount: refund.cogs });
			// Податок повернення — частка податку замовлення пропорційно сумі повернення
			let rtax = null;
			if (calc && money.D(o.total).sign() > 0) {
				const ratio = money.D(r.amount).div(o.total, 10);
				const scaled = JSON.parse(JSON.stringify(calc));
				for (const l of scaled.lines) for (const t of l.taxes) ((t.base = money.D(t.base).times(ratio).round(4).toString()), (t.amount = money.D(t.amount).times(ratio).round(4).toString()));
				rtax = { direction: "output", calc: scaled, party, currency: o.currency_iso, k: k.toString(), sign: -1 };
			}
			docs.push({ doc_type: "order_refund", ref: String(r.id), id_organization: Number(o.id_organization), date: ymd(r.d), date_doc: ymd(r.d), description: refund.number, vars: { order, refund }, tax: rtax });
		}
		return docs;
	},
	async list(from, to, idOrg) {
		const [rows] = await pool.query(
			`SELECT id FROM \`${P}orders\` WHERE deleted_at IS NULL AND id_organization IS NOT NULL AND date_order_day >= ? AND date_order_day <= ?${idOrg ? " AND id_organization = ?" : ""}`,
			idOrg ? [from, to, idOrg] : [from, to]
		);
		return rows.map((r) => Number(r.id));
	},
});

/** Операції з грошима */
registerProvider("money_operation", {
	docTypes: ["money_receipt", "money_payment", "money_transfer", "money_fee"],
	async load(id) {
		const [[m]] = await pool.query(
			`SELECT m.*, DATE(m.op_date) AS d, a.type AS account_type, a.currency AS account_currency, a2.type AS account_type_to, i.code AS item, i.activity,
			        ord.id_client AS o_client, ord.id_client_org AS o_client_org
			   FROM \`${P}money_operations\` m LEFT JOIN \`${P}money_accounts\` a ON a.id = m.id_account LEFT JOIN \`${P}money_accounts\` a2 ON a2.id = m.id_account_to
			   LEFT JOIN \`${P}money_cashflow_items\` i ON i.id = m.id_cashflow_item
			   LEFT JOIN \`${P}orders\` ord ON m.entity = 'order' AND ord.id = m.id_entity
			  WHERE m.id = ?`,
			[Number(id)]
		);
		if (!m || m.status !== "posted" || !m.id_account) return [];
		const client = m.entity === "order" ? Number(m.o_client_org || m.o_client) || null : Number(m.id_client) || null;
		const op = {
			id: Number(m.id),
			number: m.number,
			type: m.type,
			amount: String(m.amount),
			currency: m.currency,
			amount_base: m.amount_base == null ? null : String(m.amount_base),
			rate: m.rate == null ? null : String(m.rate),
			amount_to: m.amount_to == null ? null : String(m.amount_to),
			currency_to: m.currency_to || null,
			account_type: m.account_type || "",
			account_type_to: m.account_type_to || "",
			money_account: Number(m.id_account) || null,
			money_account_to: Number(m.id_account_to) || null,
			item: m.item || "",
			id_item: Number(m.id_cashflow_item) || null,
			activity: m.activity || "",
			client,
			supplier: Number(m.id_supplier) || null,
			employee: Number(m.id_employee) || null,
			party_type: client ? "client" : m.id_supplier ? "supplier" : m.id_employee ? "employee" : "",
			contract: Number(m.id_contract) || null,
			order: m.entity === "order" ? Number(m.id_entity) : null,
			source: m.source || "",
		};
		return [{ doc_type: `money_${m.type}`, ref: String(m.id), id_organization: Number(m.id_organization), date: ymd(m.d), date_doc: ymd(m.d), description: [m.number, m.description].filter(Boolean).join(" · "), vars: { op } }];
	},
	async list(from, to, idOrg) {
		const [rows] = await pool.query(
			`SELECT id FROM \`${P}money_operations\` WHERE op_date >= ? AND op_date < DATE_ADD(?, INTERVAL 1 DAY)${idOrg ? " AND id_organization = ?" : ""}`,
			idOrg ? [from, to, idOrg] : [from, to]
		);
		return rows.map((r) => Number(r.id));
	},
});

/* ═══ Черга ═══ */
/** Поставити документ у чергу (у транзакції документа, якщо передано conn) */
async function enqueue(q, sourceType, sourceId, idRepost = null) {
	if (!PROVIDERS.has(sourceType) || !sourceId) return;
	await (q || pool).query(
		// Звичайна подія не знімає позначку задачі з документа, що ще чекає (хід перепроведення не збивається)
		`INSERT INTO ${T.q} (source_type, source_id, status, attempts, next_try, date_queued, id_repost) VALUES (?, ?, 'pending', 0, NOW(), NOW(), ?)
		 ON DUPLICATE KEY UPDATE id_repost = COALESCE(VALUES(id_repost), IF(status = 'pending', id_repost, NULL)), status = 'pending', attempts = 0, error = NULL, next_try = NOW(), date_queued = NOW()`,
		[sourceType, Number(sourceId), idRepost]
	);
}

/* ═══ Правила ═══ */
const parseJson = (v, d = null) => {
	if (v == null) return d;
	if (typeof v === "object") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		return d;
	}
};
function ruleRow(r) {
	return {
		id: Number(r.id),
		id_chart: Number(r.id_chart),
		code: r.code,
		version: Number(r.version),
		doc_type: r.doc_type,
		name: r.name,
		condition: r.condition_expr || "",
		date_from: ymd(r.date_from),
		date_to: ymd(r.date_to),
		lines: parseJson(r.lines, []),
		sort_order: Number(r.sort_order) || 0,
		active: !!r.active,
		is_current: !!r.is_current,
		package: r.package || null,
		note: r.note || "",
		date_add: r.date_add,
	};
}
async function rules(idChart, { history = false } = {}) {
	await ready();
	const [rows] = await pool.query(`SELECT * FROM ${T.r} WHERE id_chart = ?${history ? "" : " AND is_current = 1"} ORDER BY doc_type, sort_order, code, version DESC`, [Number(idChart)]);
	return rows.map(ruleRow);
}
async function ruleHistory(idChart, code) {
	const [rows] = await pool.query(`SELECT * FROM ${T.r} WHERE id_chart = ? AND code = ? ORDER BY version DESC`, [Number(idChart), String(code)]);
	return rows.map(ruleRow);
}

/** Перевірити рядки правила: формули компілюються, рахунки (якщо літерали) є в плані */
async function checkRule(idChart, b) {
	const bad = (field, line, e) => httpErr(400, "rules.e.formula", { field, line, message: e && e.message ? e.message : "" });
	const comp = (src, field, line) => {
		try {
			formula.compile(src);
		} catch (e) {
			throw bad(field, line, e);
		}
	};
	if (b.condition && String(b.condition).trim()) comp(b.condition, "condition", 0);
	if (!Array.isArray(b.lines) || !b.lines.length) throw httpErr(400, "rules.e.no_lines");
	if (b.lines.length > 50) throw httpErr(400, "rules.e.too_many_lines");
	const [accs] = await pool.query(`SELECT code FROM \`${P}accounting_accounts\` WHERE id_chart = ?`, [Number(idChart)]);
	const codes = new Set(accs.map((a) => String(a.code)));
	const out = [];
	for (const [i, l] of b.lines.entries()) {
		const n = i + 1;
		const x = {};
		for (const side of ["dt", "ct"]) {
			const v = String(l[side] || "").trim();
			if (!v) throw httpErr(400, "rules.e.account", { line: n, code: "" });
			if (v.startsWith("=")) comp(v.slice(1), side, n);
			else if (!codes.has(v)) throw httpErr(400, "rules.e.account", { line: n, code: v });
			x[side] = v;
		}
		// Повторити рядок для кожного елемента списку документа (суми за рахунками груп номенклатури): елемент у формулах — line
		const each = String(l.each || "").trim();
		if (each) {
			if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(each)) throw httpErr(400, "rules.e.each", { line: n });
			x.each = each;
		}
		x.amount = String(l.amount || "").trim();
		if (!x.amount) throw httpErr(400, "rules.e.amount", { line: n });
		comp(x.amount, "amount", n);
		for (const f of ["currency", "amount_cur", "qty"]) {
			const v = String(l[f] || "").trim();
			if (v) (comp(v, f, n), (x[f] = v));
		}
		for (const side of ["dt_dims", "ct_dims"]) {
			const d = {};
			for (const [k, v] of Object.entries(l[side] || {})) {
				const s = String(v || "").trim();
				if (!s) continue;
				if (!/^[a-z][a-z0-9_]{1,31}$/.test(k)) throw httpErr(400, "rules.e.dim", { line: n, code: k });
				comp(s, `${side}.${k}`, n);
				d[k] = s;
			}
			if (Object.keys(d).length) x[side] = d;
		}
		const c = String(l.comment || "").trim().slice(0, 500);
		if (c) {
			if (c.startsWith("=")) comp(c.slice(1), "comment", n);
			x.comment = c;
		}
		out.push(x);
	}
	return out;
}

/** Зберегти правило: нове або нова версія (стара лишається в історії) */
async function saveRule(req, b) {
	await ready();
	const idChart = Number(b.id_chart);
	const [[ch]] = await pool.query(`SELECT id FROM ${T.ch} WHERE id = ?`, [idChart]);
	if (!ch) throw httpErr(400, "rules.e.chart");
	const types = docTypes().map((d) => d.doc_type);
	if (!types.includes(b.doc_type)) throw httpErr(400, "rules.e.doc_type");
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "rules.e.name");
	if ((b.date_from && !isDate(b.date_from)) || (b.date_to && !isDate(b.date_to)) || (b.date_from && b.date_to && b.date_to < b.date_from)) throw httpErr(400, "rules.e.dates");
	const lines = await checkRule(idChart, b);
	let code = String(b.code || "").trim().toLowerCase();
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		let version = 1;
		let pkg = null;
		if (b.id) {
			const [[cur]] = await conn.query(`SELECT * FROM ${T.r} WHERE id = ? FOR UPDATE`, [Number(b.id)]);
			if (!cur) throw httpErr(404, "rules.e.not_found");
			code = cur.code;
			pkg = cur.package;
			const [[mx]] = await conn.query(`SELECT MAX(version) AS v FROM ${T.r} WHERE id_chart = ? AND code = ?`, [cur.id_chart, cur.code]);
			version = Number(mx.v) + 1;
			await conn.query(`UPDATE ${T.r} SET is_current = 0 WHERE id_chart = ? AND code = ?`, [cur.id_chart, cur.code]);
		} else {
			if (!CODE_RE.test(code)) throw httpErr(400, "rules.e.code");
			const [[dup]] = await conn.query(`SELECT id FROM ${T.r} WHERE id_chart = ? AND code = ?`, [idChart, code]);
			if (dup) throw httpErr(409, "rules.e.duplicate");
		}
		const [r] = await conn.query(
			`INSERT INTO ${T.r} (id_chart, code, version, is_current, doc_type, name, condition_expr, date_from, date_to, \`lines\`, sort_order, active, package, note, id_user, date_add)
			 VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
			[
				idChart,
				code,
				version,
				b.doc_type,
				name,
				String(b.condition || "").trim() || null,
				b.date_from || null,
				b.date_to || null,
				JSON.stringify(lines),
				parseInt(b.sort_order, 10) || 0,
				b.active === false ? 0 : 1,
				pkg,
				String(b.note || "").trim().slice(0, 1000) || null,
				Number(req.user.userId || req.user.id) || null,
			]
		);
		await conn.commit();
		return { id: Number(r.insertId), version };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

async function removeRule(id) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.r} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "rules.e.not_found");
	const [[used]] = await pool.query(`SELECT 1 AS x FROM ${T.j} WHERE rule_refs LIKE ? LIMIT 1`, [`%${r.code}@%`]);
	// Використане правило не видаляємо — вимикаємо (історія проведень має посилатися на нього)
	if (used) {
		await pool.query(`UPDATE ${T.r} SET active = 0 WHERE id_chart = ? AND code = ? AND is_current = 1`, [r.id_chart, r.code]);
		return { deactivated: true };
	}
	await pool.query(`DELETE FROM ${T.r} WHERE id_chart = ? AND code = ?`, [r.id_chart, r.code]);
	return {};
}

/* ═══ Типові правила ═══ */
const RULE_TEMPLATES = new Map();
function registerRuleTemplate(chartCode, list) {
	RULE_TEMPLATES.set(chartCode, list);
}
registerRuleTemplate("generic_ifrs", require("./templates/generic-ifrs-rules"));
/** Порівнюваний вигляд рядків правила (порядок ключів JSON у базі інший) */
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const sameRule = (cur, t, lines) =>
	cur.doc_type === t.doc_type && String(cur.condition_expr || "") === String(t.condition || "") && Number(cur.sort_order) === Number(t.sort_order || 0) && JSON.stringify(canon(parseJson(cur.lines, []))) === JSON.stringify(canon(lines));

/**
 * Типові правила плану: нові додаються; наявні, яких не змінювала людина (id_user порожній), отримують нову версію, якщо
 * шаблон змінився; змінені вручну лишаються (kept — їхні коди). Стара версія — в історії правила, ознака "діє" зберігається.
 */
async function installDefaults(idChart, lang = "en") {
	await ready();
	const [[ch]] = await pool.query(`SELECT id, code FROM ${T.ch} WHERE id = ?`, [Number(idChart)]);
	if (!ch) throw httpErr(404, "rules.e.chart");
	const list = RULE_TEMPLATES.get(ch.code);
	if (!list) throw httpErr(404, "rules.e.no_defaults");
	let added = 0;
	let updated = 0;
	const kept = [];
	for (const t of list) {
		const [[ex]] = await pool.query(`SELECT * FROM ${T.r} WHERE id_chart = ? AND code = ? ORDER BY is_current DESC, version DESC LIMIT 1`, [ch.id, t.code]);
		const lines = await checkRule(ch.id, t);
		if (ex) {
			if (sameRule(ex, t, lines)) continue;
			if (ex.id_user || !ex.package) {
				kept.push(t.code);
				continue;
			}
			const conn = await pool.getConnection();
			try {
				await conn.beginTransaction();
				await conn.query(`UPDATE ${T.r} SET is_current = 0 WHERE id_chart = ? AND code = ?`, [ch.id, t.code]);
				await conn.query(
					`INSERT INTO ${T.r} (id_chart, code, version, is_current, doc_type, name, condition_expr, date_from, date_to, \`lines\`, sort_order, active, package, note, date_add) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
					[ch.id, t.code, Number(ex.version) + 1, t.doc_type, ex.name, t.condition || null, ex.date_from, ex.date_to, JSON.stringify(lines), t.sort_order || 0, ex.active, ex.package, ex.note]
				);
				await conn.commit();
			} catch (e) {
				await conn.rollback().catch(() => {});
				throw e;
			} finally {
				conn.release();
			}
			updated++;
			continue;
		}
		await pool.query(
			`INSERT INTO ${T.r} (id_chart, code, version, is_current, doc_type, name, condition_expr, \`lines\`, sort_order, active, package, date_add) VALUES (?, ?, 1, 1, ?, ?, ?, ?, ?, 1, 'core', NOW())`,
			[ch.id, t.code, t.doc_type, (t.names && (t.names[lang] || t.names.en)) || t.code, t.condition || null, JSON.stringify(lines), t.sort_order || 0]
		);
		added++;
	}
	return { added, updated, kept };
}

/* ═══ Обчислення рядків ═══ */
async function evalRule(rule, doc) {
	const params = require("./params");
	const ctx = { date: doc.date, id_organization: doc.id_organization, country: doc.country || undefined };
	let vars = doc.vars;
	const ev = (src) => params.evaluate(src, vars, ctx);
	if (rule.condition) {
		const c = await ev(rule.condition);
		const yes = c === true || (c && typeof c.isZero === "function" ? !c.isZero() : !!c && c !== "0");
		if (!yes) return [];
	}
	const out = [];
	const work = [];
	for (const l of rule.lines) {
		if (!l.each) {
			work.push([l, null]);
			continue;
		}
		const list = l.each.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), doc.vars || {});
		if (!Array.isArray(list)) throw new Error(`rule ${rule.code}: "${l.each}" is not a list of the document`);
		for (const item of list) work.push([l, item]);
	}
	for (const [l, item] of work) {
		vars = item ? { ...doc.vars, line: item } : doc.vars;
		const amt = await ev(l.amount);
		if (amt === null || amt === undefined || amt === "") continue;
		const a = money.D(formula.toJson(amt));
		if (a.isZero()) continue;
		const acc = async (v) => (v.startsWith("=") ? String(formula.toJson(await ev(v.slice(1))) || "") : v);
		const x = { dt: await acc(l.dt), ct: await acc(l.ct), amount: a.toString() };
		if (l.currency) x.currency = formula.toJson(await ev(l.currency)) || null;
		if (l.amount_cur) x.amount_cur = formula.toJson(await ev(l.amount_cur));
		if (l.qty) x.qty = formula.toJson(await ev(l.qty));
		for (const side of ["dt_dims", "ct_dims"]) {
			if (!l[side]) continue;
			x[side] = {};
			for (const [k, v] of Object.entries(l[side])) {
				const r = formula.toJson(await ev(v));
				if (r !== null && r !== "" && r !== "0") x[side][k] = Number(r);
			}
		}
		if (l.comment) x.comment = l.comment.startsWith("=") ? String(formula.toJson(await ev(l.comment.slice(1))) || "") : l.comment;
		out.push(x);
	}
	return out;
}

/** Основна книга; date_start — дата початку обліку (controllers/accounting/opening.js): раніші документи не проводяться */
async function ledgerOf(idOrg) {
	const [[l]] = await pool.query(`SELECT l.*, (SELECT o.date_start FROM ${T.op} o WHERE o.id_ledger = l.id) AS date_start FROM ${T.led} l WHERE l.id_organization = ? AND l.is_primary = 1 AND l.active = 1`, [Number(idOrg)]);
	return l ? { ...l, date_start: ymd(l.date_start) } : null;
}

/**
 * Внутрішньогрупова операція: контрагент документа — інша організація групи (organizations.id_client / id_supplier).
 * Правила отримують змінні group.intragroup (так / ні) і group.organization (id організації-партнера або 0).
 */
async function partnerOf(doc) {
	const v = doc.vars || {};
	const party = { client: null, supplier: null };
	for (const k of ["order", "op", "doc", "refund", "cost"]) {
		const x = v[k];
		if (!x || typeof x !== "object") continue;
		if (!party.client && Number(x.client)) party.client = Number(x.client);
		if (!party.supplier && Number(x.supplier)) party.supplier = Number(x.supplier);
	}
	if (!party.client && !party.supplier) return null;
	return require("../organizations/organizations").groupPartner(party, doc.id_organization);
}

/** Рядки документа за правилами (без проведення) */
async function buildDoc(doc, ledger) {
	const partner = await partnerOf(doc);
	doc.vars = { ...(doc.vars || {}), group: { intragroup: !!partner, organization: partner || 0 } };
	const [rs] = await pool.query(
		`SELECT * FROM ${T.r} WHERE id_chart = ? AND doc_type = ? AND is_current = 1 AND active = 1 AND (date_from IS NULL OR date_from <= ?) AND (date_to IS NULL OR date_to >= ?) ORDER BY sort_order, code`,
		[ledger.id_chart, doc.doc_type, doc.date, doc.date]
	);
	const lines = [];
	const refs = [];
	for (const r of rs.map(ruleRow)) {
		const ls = await evalRule(r, doc);
		if (ls.length) (lines.push(...ls), refs.push(`${r.code}@${r.version}`));
	}
	// Партнер групи входить у відбиток лише коли є (відбитки звичайних документів не змінюються)
	const fingerprint = crypto.createHash("sha1").update(JSON.stringify(partner ? { d: doc.date, l: lines, g: partner } : { d: doc.date, l: lines })).digest("hex");
	return { lines, rule_refs: refs.join(","), fingerprint, rules: rs.length, partner };
}

const tooEarly = (doc, ledger) => !!ledger.date_start && doc.date < ledger.date_start;

/* ═══ Обробка документа ═══ */
async function processDoc(sourceType, sourceId, { repost = false } = {}) {
	await ready();
	const p = PROVIDERS.get(sourceType);
	if (!p) return { status: "skipped", reason: "provider" };
	const journal = require("./journal");
	const periods = require("./periods");
	const docs = await p.load(sourceId);
	const [existing] = await pool.query(`SELECT id, id_ledger, id_organization, source_ref, fingerprint, date_op FROM ${T.j} WHERE source_type = ? AND source_id = ? AND status = 'posted' AND reversal_of IS NULL`, [sourceType, Number(sourceId)]);
	const keep = new Set();
	const live = new Set(); // частини документа, що мають бути в книзі
	let posted = 0;
	let reversed = 0;
	const reasons = [];
	const changed = []; // [організація, дата] нових і сторнованих проведень
	const reverseOld = async (j, newDate) => {
		const orig = ymd(j.date_op);
		const ok = await periods.check(SYSTEM_REQ, j.id_organization, orig);
		const today = new Date().toISOString().slice(0, 10);
		let d = ok.ok ? orig : newDate && newDate > orig ? newDate : today;
		if (d < orig) d = orig;
		await journal.reverse(SYSTEM_REQ, j.id, { date: d });
		changed.push([Number(j.id_organization), d]);
		reversed++;
	};
	for (const doc of docs) {
		const ledger = await ledgerOf(doc.id_organization);
		if (!ledger || !ledger.id_chart) {
			reasons.push("no_ledger");
			live.add(`${doc.doc_type}:${doc.ref}`);
			continue;
		}
		// До дати початку обліку — лише початкові залишки: таке проведення сторнується нижче
		if (tooEarly(doc, ledger)) {
			reasons.push("before_start");
			continue;
		}
		const ref = `${doc.doc_type}:${doc.ref}`;
		live.add(ref);
		const built = await buildDoc(doc, ledger);
		const old = existing.find((j) => j.source_ref === ref && Number(j.id_ledger) === Number(ledger.id));
		if (old && old.fingerprint === built.fingerprint) {
			keep.add(Number(old.id));
			continue;
		}
		if (old) {
			await reverseOld(old, doc.date);
			keep.add(Number(old.id));
		}
		if (!built.lines.length) {
			reasons.push(built.rules ? "no_lines" : "no_rules");
			continue;
		}
		await journal.post(SYSTEM_REQ, {
			id_organization: doc.id_organization,
			id_ledger: ledger.id,
			date_op: doc.date,
			date_doc: doc.date_doc || doc.date,
			source_type: sourceType,
			source_id: Number(sourceId),
			source_ref: ref,
			op_type: doc.doc_type,
			description: doc.description || null,
			rule_refs: built.rule_refs,
			fingerprint: built.fingerprint,
			id_partner_organization: built.partner || null,
			lines: built.lines,
		});
		changed.push([Number(doc.id_organization), doc.date]);
		posted++;
	}
	// Податковий регістр (L6): рядки документів джерела замінюються поточними
	await require("./tax")
		.record(
			sourceType,
			sourceId,
			docs.filter((d) => d.tax).map((d) => ({ ref: `${d.doc_type}:${d.ref}`, id_organization: d.id_organization, date: d.date, ...d.tax }))
		)
		.catch((e) => logging.error("[tax record]", sourceType, sourceId, e));
	// Документа (частини) більше немає — сторно
	for (const j of existing) if (!keep.has(Number(j.id)) && !live.has(j.source_ref)) await reverseOld(j, null);
	// Зміна "заднім числом": якщо від дати залежать закриття чи звіти — у перелік для бухгалтера
	if (!repost)
		for (const key of new Set(changed.map((x) => x.join("|")))) {
			const [idOrg, date] = key.split("|");
			await require("./impact").note(Number(idOrg), date, sourceType, sourceId).catch((e) => logging.error("[impact note]", sourceType, sourceId, e));
		}
	return { status: posted || reversed || !reasons.length ? "done" : "skipped", posted, reversed, reason: reasons[0] || null };
}

/** Обробити чергу: пачка limit документів; поки є активні перепроведення — підряд до BUDGET_MS */
const BUDGET_MS = 50000;
const QUEUE_LOCK = `gc_posting_${crypto.createHash("sha1").update(`${process.env.DB_NAME || ""}/${P}`).digest("hex").slice(0, 32)}`;
let running = false;
async function processQueue(limit = 200) {
	if (running) return { busy: true };
	running = true;
	let conn = null;
	let locked = false;
	let n = 0;
	const started = Date.now();
	try {
		await ready();
		conn = await pool.getConnection();
		const [[l]] = await conn.query(`SELECT GET_LOCK(?, 0) AS ok`, [QUEUE_LOCK]);
		locked = Number(l && l.ok) === 1;
		if (!locked) return { busy: true };
		const active = await collectReposts();
		do {
			const k = await processBatch(limit);
			n += k;
			if (!active || !k) break;
		} while (Date.now() - started < BUDGET_MS);
		if (active) await finishReposts();
	} finally {
		if (conn) {
			if (locked) await conn.query(`SELECT RELEASE_LOCK(?)`, [QUEUE_LOCK]).catch(() => {});
			conn.release();
		}
		running = false;
	}
	return { processed: n };
}
async function processBatch(limit) {
	const [rows] = await pool.query(`SELECT source_type, source_id, attempts, id_repost FROM ${T.q} WHERE status IN ('pending', 'error') AND attempts < ? AND next_try <= NOW() ORDER BY date_queued LIMIT ?`, [MAX_ATTEMPTS, limit]);
	for (const r of rows) {
		try {
			const res = await processDoc(r.source_type, r.source_id, { repost: !!r.id_repost });
			await pool.query(`UPDATE ${T.q} SET status = ?, error = ?, attempts = attempts + 1, date_done = NOW() WHERE source_type = ? AND source_id = ? AND status IN ('pending', 'error')`, [
				res.status,
				res.reason,
				r.source_type,
				r.source_id,
			]);
		} catch (e) {
			if (!e.status) logging.error(e);
			const msg = e.status ? require("../../config/i18n/i18n").__({ phrase: e.message, locale: process.env.APP_LOCALE || "uk" }, e.vars || {}) : String(e.message || e);
			await pool.query(
				`UPDATE ${T.q} SET status = 'error', error = ?, attempts = attempts + 1, next_try = DATE_ADD(NOW(), INTERVAL ? MINUTE), date_done = NOW() WHERE source_type = ? AND source_id = ?`,
				[msg.slice(0, 1000), Math.min(60, 2 ** (Number(r.attempts) + 1)), r.source_type, r.source_id]
			);
		}
	}
	return rows.length;
}

/* ═══ Перепроведення за період ═══ */
/** Створити задачу: f { source_type?, id_organization?, from, to }. Документи збирає й обробляє processQueue */
async function startRepost(req, f) {
	await ready();
	if (!isDate(f.from) || !isDate(f.to) || f.to < f.from) throw httpErr(400, "rules.e.dates");
	if (f.source_type && !PROVIDERS.has(f.source_type)) throw httpErr(400, "rules.e.source");
	const allowed = req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
	const idOrg = Number(f.id_organization) || null;
	if (allowed && (!idOrg || !allowed.includes(idOrg))) throw httpErr(403, "rules.e.repost_org");
	const [[dup]] = await pool.query(`SELECT id FROM ${T.rp} WHERE status IN ('queued', 'running') AND id_organization <=> ? AND source_type <=> ? AND date_from = ? AND date_to = ?`, [idOrg, f.source_type || null, f.from, f.to]);
	if (dup) throw httpErr(409, "rules.e.repost_active");
	const [r] = await pool.query(`INSERT INTO ${T.rp} (id_organization, source_type, date_from, date_to, status, id_user, date_add) VALUES (?, ?, ?, ?, 'queued', ?, NOW())`, [
		idOrg,
		f.source_type || null,
		f.from,
		f.to,
		req && req.user ? Number(req.user.userId || req.user.id) || null : null,
	]);
	// Почати одразу; якщо чергу зараз обробляє інший процес — задачу підхопить планувальник
	setImmediate(() => processQueue().catch((e) => logging.error("[repost]", e)));
	return { id: Number(r.insertId) };
}
/** Зібрати документи нових задач; повертає, чи є активні задачі */
async function collectReposts() {
	const [jobs] = await pool.query(`SELECT * FROM ${T.rp} WHERE status = 'queued' ORDER BY id`);
	for (const j of jobs) {
		try {
			let n = 0;
			for (const s of j.source_type ? [j.source_type] : [...PROVIDERS.keys()]) {
				const p = PROVIDERS.get(s);
				if (!p || !p.list) continue;
				for (const id of await p.list(ymd(j.date_from), ymd(j.date_to), Number(j.id_organization) || null)) (await enqueue(pool, s, id, j.id), n++);
			}
			await pool.query(`UPDATE ${T.rp} SET status = 'running', total = ?, date_start = NOW() WHERE id = ?`, [n, j.id]);
		} catch (e) {
			logging.error("[repost collect]", j.id, e);
			await pool.query(`UPDATE ${T.rp} SET status = 'error', error = ?, date_done = NOW() WHERE id = ?`, [String(e.message || e).slice(0, 1000), j.id]);
		}
	}
	const [[a]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.rp} WHERE status = 'running'`);
	return Number(a.n) > 0;
}
/** Завершити задачі, документи яких оброблено (помилки, що ще повторюються, — теж оброблені: їх видно в черзі) */
async function finishReposts() {
	const [jobs] = await pool.query(
		`SELECT r.*, (SELECT COUNT(*) FROM ${T.q} q WHERE q.id_repost = r.id AND q.status = 'pending') AS pending, (SELECT COUNT(*) FROM ${T.q} q WHERE q.id_repost = r.id AND q.status = 'error') AS errors
		   FROM ${T.rp} r WHERE r.status = 'running'`
	);
	for (const j of jobs) {
		if (Number(j.pending)) continue;
		await pool.query(`UPDATE ${T.rp} SET status = 'done', errors = ?, date_done = NOW() WHERE id = ?`, [Number(j.errors), j.id]);
		if (!j.id_user) continue;
		const __ = (phrase, vars) => require("../../config/i18n/i18n").__({ phrase, locale: process.env.APP_LOCALE || "uk" }, vars || {});
		Promise.resolve(
			require("../notifications").notify({
				type: "accounting",
				channels: ["inapp"],
				audience: { user: Number(j.id_user) },
				key: `accounting_repost_${j.id}`,
				priority: 4,
				payload: { title: __("rules.repost_done"), message: __("rules.repost_done_text", { from: ymd(j.date_from), to: ymd(j.date_to), total: Number(j.total), errors: Number(j.errors) }), url: "/finance/rules/?tab=queue", date: new Date().toISOString() },
			})
		).catch(() => {});
	}
}
/** Останні задачі з ходом: done — скільки документів уже оброблено */
async function reposts(req) {
	await ready();
	const a = req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null;
	if (a && !a.length) return { rows: [] };
	const [rows] = await pool.query(
		`SELECT r.*, o.name_short AS organization, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS author,
		        IF(r.status = 'running', (SELECT COUNT(*) FROM ${T.q} q WHERE q.id_repost = r.id AND q.status = 'pending'), 0) AS pending,
		        IF(r.status = 'running', (SELECT COUNT(*) FROM ${T.q} q WHERE q.id_repost = r.id AND q.status = 'error'), r.errors) AS errs
		   FROM ${T.rp} r LEFT JOIN ${T.org} o ON o.id = r.id_organization LEFT JOIN \`${P}users\` u ON u.id = r.id_user
		  ${a ? "WHERE r.id_organization IN (?)" : ""} ORDER BY r.id DESC LIMIT 10`,
		a ? [a] : []
	);
	return {
		rows: rows.map((r) => ({
			id: Number(r.id),
			organization: r.organization || "",
			source_type: r.source_type || "",
			from: ymd(r.date_from),
			to: ymd(r.date_to),
			status: r.status,
			total: Number(r.total) || 0,
			done: r.status === "done" ? Number(r.total) || 0 : r.status === "running" ? Math.max(0, Number(r.total) - Number(r.pending)) : 0,
			errors: Number(r.errs) || 0,
			error: r.error || "",
			author: r.author || "",
			date_add: r.date_add,
			date_done: r.date_done,
		})),
	};
}

async function queue(f = {}) {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	if (["pending", "done", "skipped", "error"].includes(f.status)) (where.push("status = ?"), params.push(f.status));
	if (f.source_type) (where.push("source_type = ?"), params.push(String(f.source_type)));
	const [rows] = await pool.query(`SELECT * FROM ${T.q} WHERE ${where.join(" AND ")} ORDER BY date_queued DESC LIMIT 300`, params);
	const [counts] = await pool.query(`SELECT status, COUNT(*) AS n FROM ${T.q} GROUP BY status`);
	return {
		rows: rows.map((r) => ({ source_type: r.source_type, source_id: String(r.source_id), status: r.status, attempts: Number(r.attempts), error: r.error, date_queued: r.date_queued, date_done: r.date_done })),
		counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
	};
}
async function retryErrors() {
	const [r] = await pool.query(`UPDATE ${T.q} SET status = 'pending', attempts = 0, next_try = NOW() WHERE status = 'error'`);
	return { queued: r.affectedRows };
}

/** Перевірка: що буде проведено для документа (без запису) */
async function dryRun(sourceType, sourceId) {
	await ready();
	const p = PROVIDERS.get(sourceType);
	if (!p) throw httpErr(400, "rules.e.source");
	const docs = await p.load(sourceId);
	const out = [];
	for (const doc of docs) {
		const ledger = await ledgerOf(doc.id_organization);
		const item = { doc_type: doc.doc_type, ref: doc.ref, date: doc.date, id_organization: doc.id_organization, vars: doc.vars, ledger: ledger ? ledger.name : null, lines: [], rule_refs: "", error: null };
		if (!ledger || !ledger.id_chart) item.error = "no_ledger";
		else if (tooEarly(doc, ledger)) item.error = "before_start";
		else
			try {
				const b = await buildDoc(doc, ledger);
				item.lines = b.lines;
				item.rule_refs = b.rule_refs;
				if (!b.rules) item.error = "no_rules";
			} catch (e) {
				item.error = e.message;
			}
		out.push(item);
	}
	const [existing] = await pool.query(`SELECT id, number, date_op, status, source_ref, rule_refs FROM ${T.j} WHERE source_type = ? AND source_id = ? ORDER BY id`, [sourceType, Number(sourceId)]);
	return { docs: out, journal: existing.map((j) => ({ ...j, id: Number(j.id), date_op: ymd(j.date_op) })) };
}

/**
 * Порівняти документ з його проведеннями (без запису) — контроль цілісності (controllers/accounting/integrity.js).
 * Повертає розбіжності: [{ state, doc_type, ref, date, id_organization, id_journal, number }]
 *   missing  — документ має проводки, але не проведений; changed — проведений з іншими даними;
 *   rules    — після проведення змінилися правила; extra — проведення є, а документа (частини) вже немає; no_rules — немає правил
 */
async function compare(sourceType, sourceId, ledgers = new Map()) {
	const docs = await PROVIDERS.get(sourceType).load(sourceId);
	const [old] = await pool.query(`SELECT id, number, id_ledger, id_organization, source_ref, fingerprint, rule_refs, date_op FROM ${T.j} WHERE source_type = ? AND source_id = ? AND status = 'posted' AND reversal_of IS NULL`, [sourceType, Number(sourceId)]);
	const out = [];
	const seen = new Set();
	for (const doc of docs) {
		const org = Number(doc.id_organization);
		if (!ledgers.has(org)) ledgers.set(org, await ledgerOf(org));
		const ledger = ledgers.get(org);
		if (!ledger || !ledger.id_chart || tooEarly(doc, ledger)) continue;
		const ref = `${doc.doc_type}:${doc.ref}`;
		const j = old.find((x) => x.source_ref === ref && Number(x.id_ledger) === Number(ledger.id));
		if (j) seen.add(Number(j.id));
		const built = await buildDoc(doc, ledger);
		if (j && j.fingerprint === built.fingerprint) continue;
		let state = null;
		if (!j) state = built.lines.length ? "missing" : built.rules ? null : "no_rules";
		else state = !built.lines.length ? "extra" : (j.rule_refs || "") !== built.rule_refs.slice(0, 255) ? "rules" : "changed";
		if (state) out.push({ state, doc_type: doc.doc_type, ref: doc.description || `#${doc.ref}`, date: doc.date, id_organization: org, id_journal: j ? Number(j.id) : null, number: j ? j.number : "" });
	}
	for (const j of old) if (!seen.has(Number(j.id))) out.push({ state: "extra", doc_type: String(j.source_ref || "").split(":")[0], ref: j.source_ref || "", date: ymd(j.date_op), id_organization: Number(j.id_organization), id_journal: Number(j.id), number: j.number });
	return out;
}

module.exports = {
	compare, ready, registerProvider, docTypes, enqueue, rules, ruleHistory, saveRule, removeRule, registerRuleTemplate, installDefaults,
	processDoc, processQueue, startRepost, reposts, queue, retryErrors, dryRun, PROVIDERS, evalRule, ruleTemplates: () => RULE_TEMPLATES,
};
// Провайдери складу (L8): складські документи і додаткові витрати; ОЗ і НМА (L9)
require("./inventory");
require("./assets");
require("./asset-care");
require("../finance/settlements-postings");
require("./customs");
require("./commission");
// Зарплата: розрахунки за місяць і депоновані суми
require("../hr/payroll");
require("../hr/payouts");
