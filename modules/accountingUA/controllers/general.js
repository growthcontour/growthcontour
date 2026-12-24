"use strict";

/**
 * ФОП на загальній системі (ст. 177 ПКУ): облік витрат, чистий дохід, ПДФО, військовий збір, ЄСВ, Типова форма обліку (наказ № 261).
 *  - Доходи — книга доходів (controllers/income.js), без ПДВ.
 *  - Витрати: собівартість проданих товарів — у день отримання доходу, пропорційно оплаті замовлення; повернення товару на склад
 *    зменшує її; оплата праці, податки і ЄСВ, інші витрати — у день сплати, за статтями руху коштів; валюта — за курсом НБУ.
 *    Амортизація — за бажанням (позначка в профілі): прямолінійно від первісної вартості за податковими картками активів.
 *  - Не витрати: оплата товару постачальнику (витратою є собівартість проданого), основні засоби, власні ПДФО і військовий збір,
 *    ПДВ, позики, вилучення власника. Людина може виключити чи повернути запис; рішення зберігаються після оновлення.
 *  - ПДФО і збір: аванси з чистого доходу кожного з кварталів 1–3 (збитковий квартал — без авансу), остаточно — за рік.
 *  - ЄСВ за себе: з чистого доходу місяця, не менше мінімальної і не більше максимальної бази; місяць без доходу — нуль або
 *    мінімальний внесок за вибором у профілі.
 */
const money = require("../../../helpers/money");
const { pool, P, T, httpErr, isDate, ymd, pad, monthEnd, ensure } = require("./db");
const fop = require("./fop");
const income = require("./income");

const D = (v) => money.D(v || 0);
const { pv } = income;
const CATEGORIES = ["goods", "wages", "taxes", "other", "depreciation"];
const EXCLUDED = ["stock", "personal", "no_document", "assets", "vat", "own_tax", "loan", "transfer", "other"];
/** Стаття руху коштів → графа витрат; решта статей — інші витрати */
const ITEM_CATEGORY = { salary: "wages", taxes: "taxes", tax_social: "taxes", tax_payroll: "wages" };
/** Стаття руху коштів → причина, з якої сплата не є витратою */
const ITEM_EXCLUDED = { suppliers: "stock", customs: "stock", assets: "assets", loans: "loan", owner: "personal", transfer: "transfer", tax_vat: "vat", tax_income: "own_tax", tax_levy: "own_tax", tax_simplified: "own_tax" };

const isGeneralFop = (org) => org.entity_type === "sole_proprietor";
/** Чи діє загальна система на дату (за списком профілів) */
const generalOn = (list, date) => list.find((p) => fop.isGeneral(p.regime) && p.date_from <= date && (!p.date_to || p.date_to >= date)) || null;

/* ═══ Амортизація (п. 177.4.6–177.4.9) ═══ */
/** Мінімальний строк для ФОП, місяців: поліпшення земель — 15 років, будівлі, споруди, передавальні пристрої — 10, решта ОЗ — 5; земля — null */
function minMonths(group) {
	const g = String(group || "");
	if (g === "1" || g === "np") return null;
	if (g === "2") return 180;
	if (g.startsWith("3") || g === "12") return 120;
	if (g.startsWith("n")) return 0;
	return 60;
}
/** Місячна амортизація активу: [{ month: "YYYY-MM", amount }] за рік; строк — з картки, не менше мінімального */
function depreciation(a, year) {
	const min = minMonths(a.tax_group);
	if (!a.tax_group || min === null || !a.date_in_service) return [];
	const months = Math.max(Number(a.tax_months) || 0, min) || Number(a.useful_months) || 0;
	const cost = D(a.cost);
	if (!months || cost.sign() <= 0) return [];
	const index = (s) => Number(s.slice(0, 4)) * 12 + Number(s.slice(5, 7)) - 1;
	const start = index(ymd(a.date_in_service)) + 1;
	const end = Math.min(start + months - 1, a.date_disposed ? index(ymd(a.date_disposed)) : Infinity);
	const out = [];
	// Накопиченим підсумком: сума всіх місяців дорівнює вартості
	const acc = (n) => cost.times(n).div(months, 8).round(2);
	for (let i = Math.max(start, year * 12); i <= Math.min(end, year * 12 + 11); i++) out.push({ month: `${year}-${pad((i % 12) + 1)}`, amount: acc(i - start + 1).minus(acc(i - start)).toFixed(2) });
	return out;
}
async function assets(org) {
	await require("./profit").ensure();
	const [rows] = await pool.query(
		`SELECT a.id, a.code, a.name, a.cost, a.useful_months, a.date_in_service, a.date_disposed, c.tax_group, c.tax_months FROM \`${P}fa_assets\` a JOIN \`${P}modules_accountingua_fa_tax\` c ON c.id_asset = a.id
		  WHERE a.id_organization = ? AND a.status <> 'draft' ORDER BY a.code`,
		[org.id]
	);
	return rows;
}

/* ═══ Збирання витрат ═══ */
/**
 * Собівартість за оплатами: orders — Map(id → { total, sale, back, refunds }), де sale — собівартість відвантаженого, back —
 * повернутого на склад, refunds — сума повернень грошей. Частка оплат понад суму замовлення собівартості не додає.
 */
function costEntries(pays, refs, orders) {
	const out = [];
	const used = new Map();
	for (const p of pays) {
		const o = orders.get(Number(p.id_order));
		if (!o || D(o.sale).sign() <= 0 || D(o.total).sign() <= 0) continue;
		const before = used.get(Number(p.id_order)) || D(0);
		const after = money.min(before.plus(p.amount), o.total);
		used.set(Number(p.id_order), after);
		const part = (v) => D(o.sale).times(v).div(o.total, 10).round(2);
		const amount = part(after).minus(part(before));
		if (!amount.isZero()) out.push({ id_order: Number(p.id_order), source_ref: p.ref, source_type: "cogs", source_id: Number(p.id), date: p.d, amount: amount.toFixed(2), description: p.reference });
	}
	const done = new Map();
	for (const r of refs) {
		const o = orders.get(Number(r.id_order));
		if (!o || D(o.back).sign() <= 0 || D(o.refunds).sign() <= 0) continue;
		const before = done.get(Number(r.id_order)) || D(0);
		const after = before.plus(r.amount);
		done.set(Number(r.id_order), after);
		const part = (v) => D(o.back).times(v).div(o.refunds, 10).round(2);
		const amount = part(after).minus(part(before));
		if (!amount.isZero()) out.push({ id_order: Number(r.id_order), source_ref: `${r.id_order}:${r.id}`, source_type: "cogs_back", source_id: Number(r.id), date: r.d, amount: amount.neg().toFixed(2), description: r.reference });
	}
	return out;
}

async function gather(org, year) {
	const list = await fop.profiles(org.id);
	const from = `${year}-01-01`;
	const to = `${year}-12-31`;
	const { uah, missing } = await income.converter(org);
	const out = [];

	// Собівартість: усі оплати замовлень, що мають оплату або повернення в році (частки рахуються наростаючим підсумком)
	const [ids] = await pool.query(
		`SELECT DISTINCT o.id FROM ${T.o} o WHERE o.id_organization = ? AND o.deleted_at IS NULL AND (
		   EXISTS (SELECT 1 FROM ${T.op} p WHERE p.id_order = o.id AND p.status IN ('paid', 'partially_refunded', 'refunded') AND p.paid_at >= ? AND p.paid_at < DATE_ADD(?, INTERVAL 1 DAY))
		   OR EXISTS (SELECT 1 FROM ${T.or} r WHERE r.id_order = o.id AND r.amount > 0 AND r.date_add >= ? AND r.date_add < DATE_ADD(?, INTERVAL 1 DAY)))`,
		[org.id, from, to, from, to]
	);
	for (let i = 0; i < ids.length; i += 1000) {
		const part = ids.slice(i, i + 1000).map((r) => r.id);
		const [heads] = await pool.query(`SELECT id, total, currency_iso FROM ${T.o} WHERE id IN (?)`, [part]);
		// Свої товари: чужі (комісія, зберігання, сировина замовника) витратами не є
		const [vals] = await pool.query(
			`SELECT v.ref_id, -SUM(IF(v.type <> 'return', v.amount, 0)) AS sale, SUM(IF(v.type = 'return', v.amount, 0)) AS back FROM \`${P}inventory_valuation\` v JOIN \`${P}products_warehouses\` w ON w.id = v.id_warehouse
			  WHERE v.ref_type = 'order' AND v.ref_id IN (?) AND w.type NOT IN ('consigned', 'custody', 'tolling') GROUP BY v.ref_id`,
			[part]
		);
		const [pays] = await pool.query(
			`SELECT p.id, p.id_order, p.driver, p.transaction_id, p.amount, DATE_FORMAT(p.paid_at, '%Y-%m-%d') AS d, DATE_FORMAT(p.paid_at, '%Y-%m-%d %H:%i:%s') AS at, p.currency_iso, o.reference
			   FROM ${T.op} p JOIN ${T.o} o ON o.id = p.id_order WHERE p.id_order IN (?) AND p.status IN ('paid', 'partially_refunded', 'refunded') AND p.amount > 0 AND p.paid_at IS NOT NULL ORDER BY p.paid_at, p.id`,
			[part]
		);
		const [refs] = await pool.query(`SELECT r.id, r.id_order, r.amount, DATE_FORMAT(r.date_add, '%Y-%m-%d') AS d, COALESCE(r.number, o.reference) AS reference FROM ${T.or} r JOIN ${T.o} o ON o.id = r.id_order WHERE r.id_order IN (?) AND r.amount > 0 ORDER BY r.date_add, r.id`, [part]);
		const orders = new Map(heads.map((h) => [Number(h.id), { total: h.total, currency: h.currency_iso, sale: "0", back: "0", refunds: D(0) }]));
		for (const v of vals) Object.assign(orders.get(Number(v.ref_id)), { sale: v.sale, back: v.back });
		for (const r of refs) orders.get(Number(r.id_order)).refunds = orders.get(Number(r.id_order)).refunds.plus(r.amount);
		// Оплата не у валюті замовлення: частка — за сумою у валюті замовлення
		for (const p of pays) {
			const cur = orders.get(Number(p.id_order)).currency;
			if (p.currency_iso === cur) continue;
			const [a, b] = [await uah(p.amount, p.currency_iso, p.d), await uah("1", cur, p.d)];
			if (a && b) p.amount = D(a.amount).div(b.rate || b.amount, 6).toString();
		}
		const keys = income.paymentKeys(pays);
		for (const e of costEntries(pays.map((p, n) => ({ ...p, ref: keys[n] })), refs, orders)) out.push({ category: "goods", excluded: null, currency: "UAH", amount_currency: null, rate: null, document: null, ...e });
	}

	// Сплати: видачі й комісії, крім повернень покупцям (вони зменшують дохід)
	const [ops] = await pool.query(
		`SELECT m.id, m.type, m.number, m.amount, m.currency, DATE_FORMAT(m.op_date, '%Y-%m-%d') AS d, m.counterparty, m.description, m.id_client, i.code AS item, i.name AS item_name, c.display_name AS client, s.name AS supplier
		   FROM \`${P}money_operations\` m LEFT JOIN \`${P}money_cashflow_items\` i ON i.id = m.id_cashflow_item LEFT JOIN \`${P}clients\` c ON c.id = m.id_client LEFT JOIN \`${P}products_suppliers\` s ON s.id = m.id_supplier
		  WHERE m.id_organization = ? AND m.status = 'posted' AND m.type IN ('payment', 'fee') AND m.source <> 'order_refund' AND (i.code IS NULL OR i.code <> 'refunds') AND m.op_date >= ? AND m.op_date < DATE_ADD(?, INTERVAL 1 DAY)`,
		[org.id, from, to]
	);
	for (const m of ops) {
		const c = await uah(m.amount, m.currency, m.d);
		if (!c) continue;
		const category = ITEM_CATEGORY[m.item] || (ITEM_EXCLUDED[m.item] === "stock" ? "goods" : "other");
		out.push({
			source_type: "money", source_id: Number(m.id), source_ref: String(m.id), date: m.d, amount: c.amount, category, excluded: ITEM_EXCLUDED[m.item] || null, document: m.number,
			description: [m.item_name, m.supplier || m.client || m.counterparty, m.description].filter(Boolean).join(" · ").slice(0, 500), currency: c.currency, amount_currency: c.currency === "UAH" ? null : D(m.amount).toFixed(2), rate: c.rate,
		});
	}

	// Амортизація — в останній день місяця, якщо її обрано в профілі
	if (list.some((p) => p.depreciation && fop.isGeneral(p.regime)))
		for (const a of await assets(org))
			for (const x of depreciation(a, year)) {
				const date = monthEnd(`${x.month}-01`);
				const p = generalOn(list, date);
				if (!p || !p.depreciation || date > require("./db").today()) continue;
				out.push({ source_type: "depreciation", source_id: Number(a.id), source_ref: `${a.id}:${x.month}`, date, amount: x.amount, category: "depreciation", excluded: null, document: null, description: `${a.code} · ${a.name}`.slice(0, 500), currency: "UAH", amount_currency: null, rate: null });
			}
	return { rows: out.filter((r) => r.date >= from && r.date <= to && generalOn(list, r.date)).map(({ id_order, ...r }) => r), missing };
}

const FIELDS = { auto: ["date", "amount", "source_id", "document", "description", "currency", "amount_currency", "rate"], choice: ["category", "excluded"] };
/** Оновити автоматичні записи витрат за рік (рішення людини зберігаються) */
async function rebuild(org, year) {
	await ensure();
	if (!isGeneralFop(org)) throw httpErr(400, "modules.accountingUA.e.no_general");
	await require("../../../controllers/finance/money").ready();
	const { rows, missing } = await gather(org, year);
	await income.apply(T.eb, org, year, rows, FIELDS);
	const n = (t) => rows.filter((r) => t.includes(r.source_type)).length;
	return { goods: n(["cogs", "cogs_back"]), payments: n(["money"]), depreciation: n(["depreciation"]), missing: [...missing] };
}

/* ═══ Записи витрат ═══ */
async function save(org, b) {
	await ensure();
	const id = Number(b.id) || 0;
	const [[cur]] = id ? await pool.query(`SELECT * FROM ${T.eb} WHERE id = ? AND id_organization = ?`, [id, org.id]) : [[null]];
	if (id && !cur) throw httpErr(404, "modules.accountingUA.e.not_found");
	const auto = cur && cur.source_type !== "manual";
	if (auto && b.reset) {
		await pool.query(`UPDATE ${T.eb} SET is_edited = 0, amount_excluded = NULL, note = NULL WHERE id = ?`, [id]);
		await rebuild(org, Number(ymd(cur.date).slice(0, 4)));
		return { id };
	}
	const amount = auto ? D(cur.amount) : income.num(b.amount);
	if (amount === null || amount.isZero()) throw httpErr(400, "modules.accountingUA.e.amount");
	if (!auto && !isDate(b.date)) throw httpErr(400, "modules.accountingUA.e.date");
	const c = income.exclusion(b, amount, EXCLUDED);
	const common = { ...c, category: CATEGORIES.includes(b.category) ? b.category : "other", note: String(b.note || "").trim().slice(0, 500) || null };
	if (auto) {
		await pool.query(`UPDATE ${T.eb} SET ? WHERE id = ?`, [{ ...common, is_edited: 1 }, id]);
		return { id };
	}
	const row = { ...common, id_organization: org.id, date: b.date, amount: amount.toFixed(2), source_type: "manual", source_id: 0, document: String(b.document || "").trim().slice(0, 255) || null, description: String(b.description || "").trim().slice(0, 500) || null };
	// Без підтвердного документа витрат немає (п. 177.2, 177.4 ПКУ)
	if (!row.document && !row.excluded) throw httpErr(400, "modules.accountingUA.e.document");
	if (id) {
		await pool.query(`UPDATE ${T.eb} SET ? WHERE id = ?`, [row, id]);
		return { id };
	}
	const [r] = await pool.query(`INSERT INTO ${T.eb} SET ?, date_add = NOW()`, [row]);
	return { id: r.insertId };
}
async function remove(org, id) {
	await ensure();
	await pool.query(`DELETE FROM ${T.eb} WHERE id = ? AND id_organization = ? AND source_type = 'manual'`, [Number(id), org.id]);
	return {};
}

/* ═══ Підсумки ═══ */
/**
 * Рік за місяцями: incomes — [{ date, recognized }], expenses — [{ date, category, recognized }]. rates: { pit, mil } — ставки, %;
 * esv — масив 12 { rate, min, max, on, always } — ставка, база, чи платить ФОП за місяць, чи платить без доходу.
 */
function summarize(incomes, expenses, rates, esv) {
	const months = Array.from({ length: 12 }, () => ({ income: D(0), cost: Object.fromEntries(CATEGORIES.map((c) => [c, D(0)])) }));
	for (const e of incomes) months[Number(e.date.slice(5, 7)) - 1].income = months[Number(e.date.slice(5, 7)) - 1].income.plus(e.recognized);
	for (const e of expenses) {
		const c = months[Number(e.date.slice(5, 7)) - 1].cost;
		c[CATEGORIES.includes(e.category) ? e.category : "other"] = c[CATEGORIES.includes(e.category) ? e.category : "other"].plus(e.recognized);
	}
	const tax = (net, rate) => (net.sign() > 0 ? net.times(rate || 0).div(100).round(2) : D(0));
	months.forEach((m, i) => {
		m.expenses = CATEGORIES.reduce((s, c) => s.plus(m.cost[c]), D(0));
		m.net = m.income.minus(m.expenses);
		const s = esv[i];
		const base = !s.on ? D(0) : m.net.sign() > 0 ? money.min(money.max(m.net, s.min), s.max) : s.always ? D(s.min) : D(0);
		m.esv_base = base;
		m.esv = base.times(s.rate || 0).div(100).round(2);
	});
	const total = (list) => {
		const sum = (f) => list.reduce((s, m) => s.plus(f(m)), D(0));
		return { income: sum((m) => m.income), cost: Object.fromEntries(CATEGORIES.map((c) => [c, sum((m) => m.cost[c])])), expenses: sum((m) => m.expenses), net: sum((m) => m.net), esv: sum((m) => m.esv), esv_base: sum((m) => m.esv_base) };
	};
	// Аванси — з чистого доходу кварталу; за 4 квартал не розраховуються
	const quarters = [0, 1, 2, 3].map((q) => {
		const t = total(months.slice(q * 3, q * 3 + 3));
		return { q: q + 1, ...t, pit: q < 3 ? tax(t.net, rates.pit) : D(0), mil: q < 3 ? tax(t.net, rates.mil) : D(0) };
	});
	const y = total(months);
	const adv = (k) => quarters.reduce((s, q) => s.plus(q[k]), D(0));
	const year = { ...y, pit: tax(y.net, rates.pit), mil: tax(y.net, rates.mil), pit_advance: adv("pit"), mil_advance: adv("mil") };
	// Залишок до сплати за рік; мінус — переплата авансами
	year.pit_final = year.pit.minus(year.pit_advance);
	year.mil_final = year.mil.minus(year.mil_advance);
	return { months, quarters, year };
}

const fix = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v && typeof v === "object" && typeof v.toFixed === "function" ? v.toFixed(2) : v && typeof v === "object" && !Array.isArray(v) ? fix(v) : v]));
/** Облік доходів і витрат за рік */
async function book(org, year) {
	await ensure();
	const list = await fop.profiles(org.id);
	const active = isGeneralFop(org) && list.some((p) => fop.isGeneral(p.regime) && p.date_from <= `${year}-12-31` && (!p.date_to || p.date_to >= `${year}-01-01`));
	if (!active) return { active: false };
	const [rows] = await pool.query(`SELECT * FROM ${T.eb} WHERE id_organization = ? AND date BETWEEN ? AND ? ORDER BY date, id`, [org.id, `${year}-01-01`, `${year}-12-31`]);
	const entries = rows.map((r) => {
		const e = {
			id: Number(r.id), date: ymd(r.date), amount: D(r.amount).toFixed(2), category: r.category, source_type: r.source_type, source_id: Number(r.source_id), document: r.document || "", description: r.description || "", currency: r.currency || "UAH",
			amount_currency: r.amount_currency === null ? null : D(r.amount_currency).toFixed(2), rate: r.rate === null ? null : D(r.rate).round(4).toString(), excluded: r.excluded || null, amount_excluded: r.amount_excluded === null ? null : D(r.amount_excluded).toFixed(2), is_edited: !!r.is_edited, note: r.note || "",
		};
		return { ...e, recognized: income.recognized(e).toFixed(2) };
	});
	const incomes = (await income.entriesOf(org, year)).filter((e) => generalOn(list, e.date));
	const end = `${year}-12-31`;
	const esv = [];
	for (let m = 1; m <= 12; m++) {
		const start = `${year}-${pad(m)}-01`;
		const p = generalOn(list, monthEnd(start)) || generalOn(list, start);
		const mw = D(await pv("UA_MIN_WAGE", start));
		esv.push({ on: !!p && p.esv_self, always: !!p && p.esv_min, rate: ((await pv("UA_ESV", start)) || D(0)).toString(), min: mw.toString(), max: mw.times((await pv("UA_ESV_MAX_BASE_MW", start)) || 1).toString() });
	}
	const own = entries.filter((e) => generalOn(list, e.date));
	const s = summarize(incomes, own, { pit: ((await pv("UA_PIT", end)) || D(0)).toString(), mil: ((await pv("UA_MIL_LEVY", end)) || D(0)).toString() }, esv);
	return { active: true, year: Number(year), entries, incomes, months: s.months.map(fix), quarters: s.quarters.map(fix), total: fix(s.year) };
}

/** Аванси, сплачені за рік, — з податкового календаря (рознесена сплата); календар ведеться не з усіх кварталів — null */
async function paidAdvances(org, year) {
	const [rows] = await pool
		.query(`SELECT code, SUM(amount_fact) AS s, COUNT(*) AS n FROM \`${P}tax_obligations\` WHERE id_organization = ? AND source = 'ua' AND code IN ('fop_general_advance', 'military_general_advance') AND period LIKE ? GROUP BY code`, [org.id, `${year}-Q%`])
		.catch(() => [[]]);
	const of = (c) => rows.find((r) => r.code === c && Number(r.n) >= 3);
	return { pit: of("fop_general_advance") ? D(of("fop_general_advance").s) : null, mil: of("military_general_advance") ? D(of("military_general_advance").s) : null };
}
/** Амортизація за групами п. 177.4.9 ПКУ для додатка Ф2: чотири елементи — { opening, closing, depreciation } або null */
async function assetGroups(org, year, entries) {
	const dep = entries.filter((e) => e.source_type === "depreciation" && !D(e.recognized).isZero());
	const out = [null, null, null, null];
	if (!dep.length) return out;
	for (const a of await assets(org)) {
		const own = dep.filter((e) => e.source_id === Number(a.id)).reduce((s, e) => s.plus(e.recognized), D(0));
		if (own.isZero()) continue;
		const g = String(a.tax_group);
		const i = g === "2" ? 0 : g.startsWith("3") || g === "12" ? 1 : g.startsWith("n") ? 3 : 2;
		const since = Number(ymd(a.date_in_service).slice(0, 4));
		let before = D(0);
		for (let y = since; y < year; y++) before = depreciation(a, y).reduce((s, x) => s.plus(x.amount), before);
		const now = depreciation(a, year).reduce((s, x) => s.plus(x.amount), D(0));
		const gone = a.date_disposed && ymd(a.date_disposed) <= `${year}-12-31`;
		const x = out[i] || { opening: D(0), closing: D(0), depreciation: D(0) };
		out[i] = { opening: x.opening.plus(since < year ? D(a.cost).minus(before) : 0), closing: x.closing.plus(gone ? 0 : D(a.cost).minus(before).minus(now)), depreciation: x.depreciation.plus(own) };
	}
	return out.map((x) => x && fix(x));
}

/* ═══ Типова форма обліку доходів і витрат (наказ Мінфіну від 13.05.2021 № 261) ═══ */
/** Рядки за днями з підсумками місяців, кварталів і року: графи 1–11 */
function form(incomes, expenses) {
	const days = new Map();
	const day = (d) => days.get(d) || (days.set(d, { date: d, income: D(0), refund: D(0), docs: new Set(), ...Object.fromEntries(CATEGORIES.map((c) => [c, D(0)])) }), days.get(d));
	for (const e of incomes) {
		const x = day(e.date);
		if (D(e.recognized).sign() < 0) x.refund = x.refund.minus(e.recognized);
		else x.income = x.income.plus(e.recognized);
	}
	for (const e of expenses) {
		if (D(e.recognized).isZero()) continue;
		const x = day(e.date);
		x[e.category] = x[e.category].plus(e.recognized);
		if (e.document) x.docs.add(e.document);
	}
	const keys = ["income", "refund", ...CATEGORIES];
	const row = (label, kind, x) => {
		const net = x.income.minus(x.refund);
		return { kind, label, docs: x.docs ? [...x.docs].join(", ") : "", income: x.income.toFixed(2), refund: x.refund.toFixed(2), declared: net.toFixed(2), ...Object.fromEntries(CATEGORIES.map((c) => [c, x[c].toFixed(2)])), net: CATEGORIES.reduce((s, c) => s.minus(x[c]), net).toFixed(2) };
	};
	const sum = (list) => Object.fromEntries(keys.map((k) => [k, list.reduce((s, x) => s.plus(x[k]), D(0))]));
	const all = [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
	const out = [];
	for (let q = 0; q < 4; q++) {
		const inQ = all.filter((x) => Math.floor((Number(x.date.slice(5, 7)) - 1) / 3) === q);
		for (let m = q * 3 + 1; m <= q * 3 + 3; m++) {
			const inM = inQ.filter((x) => Number(x.date.slice(5, 7)) === m);
			if (!inM.length) continue;
			for (const x of inM) out.push(row(x.date, "day", x));
			out.push(row(m, "month", sum(inM)));
		}
		if (inQ.length) out.push(row(q + 1, "quarter", sum(inQ)));
	}
	if (all.length) out.push(row("", "year", sum(all)));
	return out;
}
/** Дані друку: форма за рік і додаток з амортизацією */
async function printData(org, year) {
	const b = await book(org, year);
	if (!b.active) throw httpErr(400, "modules.accountingUA.e.no_general");
	const list = await fop.profiles(org.id);
	const dep = b.entries.filter((e) => e.source_type === "depreciation" && D(e.recognized).sign() > 0);
	const cards = dep.length ? await assets(org) : [];
	return {
		year, rows: form(b.incomes, b.entries.filter((e) => generalOn(list, e.date))),
		assets: cards
			.map((a) => {
				const own = dep.filter((e) => e.source_id === Number(a.id));
				return { code: a.code, name: a.name, date: ymd(a.date_in_service), cost: D(a.cost).toFixed(2), months: Math.max(Number(a.tax_months) || 0, minMonths(a.tax_group) || 0) || Number(a.useful_months), amount: own.reduce((s, e) => s.plus(e.recognized), D(0)).toFixed(2), n: own.length };
			})
			.filter((a) => a.n),
	};
}

/** Перевірки: борг постачальникам за товар (витрати — лише оплачене), суми без вибору, декларація проти обліку */
async function check(org, year) {
	const b = await book(org, year);
	if (!b.active) return [];
	const out = [];
	const link = "/modules/accountingUA/taxes/";
	const [[debt]] = await pool.query(
		`SELECT COALESCE(SUM(-x.s), 0) AS s FROM (SELECT SUM(amount) AS s FROM \`${P}settlements\` WHERE id_organization = ? AND party_type = 'supplier' AND currency = 'UAH' AND doc_date <= ? GROUP BY id_party HAVING SUM(amount) < 0) x`,
		[org.id, `${year}-12-31`]
	);
	if (D(debt.s).gt("0.5") && D(b.total.cost.goods).sign() > 0) out.push({ code: "gen_unpaid", level: "warning", vars: { amount: D(debt.s).toFixed(2) }, link });
	const hidden = b.entries.filter((e) => e.source_type === "money" && e.excluded === "stock" && !e.is_edited).reduce((s, e) => s.plus(e.amount), D(0));
	if (hidden.sign() > 0 && D(b.total.cost.goods).isZero()) out.push({ code: "gen_no_cost", level: "warning", vars: { amount: hidden.toFixed(2) }, link });
	if (D(b.total.net).sign() < 0) out.push({ code: "gen_loss", level: "info", vars: { amount: D(b.total.net).abs().toFixed(2) }, link });
	const [[rep]] = await pool.query(`SELECT data FROM \`${P}modules_accountingua_reports\` WHERE id_organization = ? AND code = 'fop_general' AND year = ? AND status IN ('sent', 'accepted') ORDER BY id DESC LIMIT 1`, [org.id, year]).catch(() => [[]]);
	if (rep) {
		const val = D(require("./decl-sums").sumsOf("fop_general", rep.data).net || 0);
		if (val.minus(b.total.net).abs().gt(1)) out.push({ code: "gen_changed", level: "warning", vars: { period: String(year), declared: val.toFixed(2), book: b.total.net }, link: "/modules/accountingUA/reports/" });
	}
	return out;
}

module.exports = { CATEGORIES, EXCLUDED, minMonths, rebuild, save, remove, book, paidAdvances, assetGroups, printData, check, _test: { depreciation, costEntries, summarize, form } };
