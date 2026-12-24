"use strict";

/**
 * Книга обліку доходів платника єдиного податку (касовий метод, ст. 292 ПКУ).
 *  - Автоматичні записи: оплати замовлень повною сумою (комісія еквайрингу і платіжних систем дохід не зменшує), повернення,
 *    надходження без замовлення з операцій з грошима, взаємозаліки з покупцями (негрошовий розрахунок), списана кредиторська
 *    заборгованість (лише платники ПДВ, п. 292.3). Валюта — у гривнях за курсом НБУ на дату надходження; повернення у
 *    валюті — за курсом, за яким визнано дохід.
 *  - Не дохід (п. 292.4, 292.11): позики, власні кошти, повернення від постачальників, помилкові надходження. Причину ставить
 *    система за статтею руху коштів або людина; часткове виключення — для коштів комітента.
 *  - Оновлення книги зберігає рішення людини (вид доходу, ставка, виключення, примітка): запис впізнається за ключем джерела.
 *  - Ставки: основна; підвищена (п. 293.4, 293.5) — перевищення ліміту, негрошовий розрахунок, заборонена діяльність,
 *    діяльність не з реєстру. Розбивка за ставками і видами доходу — за кварталами, для декларації.
 */
const params = require("../../../controllers/accounting/params");
const money = require("../../../helpers/money");
const { pool, P, T, httpErr, isDate, ymd, pad, monthEnd, ensure } = require("./db");
const fop = require("./fop");

const D = (v) => money.D(v || 0);
const r2 = (v) => D(v).round(2).toFixed(2);
const pv = async (code, date) => {
	const v = await params.value(code, { date, country: "UA" });
	return v === undefined || v === null ? null : D(String(v));
};

/** Вид доходу: goods / services / mixed (частка послуг), безоплатно отримане, списана кредиторська заборгованість, інше */
const TYPES = ["goods", "services", "mixed", "free", "payables", "other"];
/** Ставка: base — основна, решта — підвищена */
const RATES = ["base", "noncash", "forbidden", "unregistered"];
/** Причини, з яких надходження не є доходом */
const EXCLUDED = ["own", "loan", "mistaken", "agent", "supplier", "assets", "transfer", "aid", "other"];
/** Стаття руху коштів → причина виключення надходження */
const ITEM_EXCLUDED = { loans: "loan", owner: "own", suppliers: "supplier", transfer: "transfer", salary: "other", taxes: "other", tax_vat: "other", tax_payroll: "other", tax_income: "other", tax_simplified: "other", tax_social: "other", tax_levy: "other", customs: "other" };

/* ═══ Збирання джерел ═══ */
/** Тип офіційного курсу: з налаштувань закриття організації, інакше — тип з джерелом НБУ, інакше — основний */
async function rateType(idOrg) {
	const s = await require("../../../controllers/accounting/closing").getSettings(idOrg).catch(() => null);
	if (s && s.id_rate_type) return s.id_rate_type;
	const [[r]] = await pool.query(`SELECT id FROM \`${P}currencies_rate_types\` WHERE provider = 'nbu' ORDER BY is_default DESC, id LIMIT 1`).catch(() => [[]]);
	return r ? Number(r.id) : null;
}

/** Перерахунок у гривні за курсом НБУ на дату; дати без курсу збираються в missing */
async function converter(org) {
	const rates = require("../../../controllers/finance/rates");
	const type = await rateType(org.id);
	const missing = new Set();
	/** Сума в гривнях за курсом на дату; курсу немає — сума не визначена, запис не потрапляє в книгу */
	const uah = async (amount, currency, date) => {
		const cur = String(currency || "UAH").toUpperCase();
		if (cur === "UAH") return { amount: r2(amount), rate: null, currency: "UAH" };
		try {
			const c = await rates.convert(String(amount), cur, "UAH", date, { type });
			return { amount: r2(c.amount), rate: c.rate.round(8).toString(), currency: cur };
		} catch (e) {
			if (!e.status) throw e;
			missing.add(`${cur} ${date}`);
			return null;
		}
	};
	return { uah, missing };
}
/** Сталі ключі оплат: orders_payments перезаписується під час синхронізації замовлення, тому — транзакція, інакше сума і час */
function paymentKeys(pays) {
	const seen = new Map();
	return pays.map((p) => {
		const basis = `${p.id_order}:${p.transaction_id ? `${p.driver || "site"}:${p.transaction_id}` : `${D(p.amount).toFixed(4)}:${p.at}`}`;
		const n = (seen.get(basis) || 0) + 1;
		seen.set(basis, n);
		return `${basis}${n > 1 ? "#" + n : ""}`.slice(0, 191);
	});
}

async function gather(org, year) {
	const from = `${year}-01-01`;
	const to = `${year}-12-31`;
	const { uah, missing } = await converter(org);
	const list = await fop.profiles(org.id);
	const [pays] = await pool.query(
		`SELECT p.id, p.id_order, p.driver, p.transaction_id, p.amount, p.currency_iso, DATE_FORMAT(p.paid_at, '%Y-%m-%d') AS d, DATE_FORMAT(p.paid_at, '%Y-%m-%d %H:%i:%s') AS at, o.reference
		   FROM ${T.op} p JOIN ${T.o} o ON o.id = p.id_order
		  WHERE o.id_organization = ? AND o.deleted_at IS NULL AND p.status IN ('paid', 'partially_refunded', 'refunded') AND p.amount > 0 AND p.paid_at >= ? AND p.paid_at < DATE_ADD(?, INTERVAL 1 DAY) ORDER BY p.id`,
		[org.id, from, to]
	);
	const [refs] = await pool.query(
		`SELECT r.id, r.id_order, r.amount, o.currency_iso, DATE_FORMAT(r.date_add, '%Y-%m-%d') AS d, COALESCE(r.number, o.reference) AS reference,
		        (SELECT DATE_FORMAT(MIN(p.paid_at), '%Y-%m-%d') FROM ${T.op} p WHERE p.id_order = r.id_order AND p.status IN ('paid', 'partially_refunded', 'refunded')) AS paid
		   FROM ${T.or} r JOIN ${T.o} o ON o.id = r.id_order
		  WHERE o.id_organization = ? AND o.deleted_at IS NULL AND r.amount > 0 AND r.date_add >= ? AND r.date_add < DATE_ADD(?, INTERVAL 1 DAY)`,
		[org.id, from, to]
	);
	const [ops] = await pool.query(
		`SELECT m.id, m.type, m.number, m.amount, m.currency, DATE_FORMAT(m.op_date, '%Y-%m-%d') AS d, m.entity, m.id_entity, m.id_employee, m.id_supplier, m.counterparty, m.description, i.code AS item, c.display_name AS client
		   FROM \`${P}money_operations\` m LEFT JOIN \`${P}money_cashflow_items\` i ON i.id = m.id_cashflow_item LEFT JOIN \`${P}clients\` c ON c.id = m.id_client
		  WHERE m.id_organization = ? AND m.status = 'posted' AND m.source NOT IN ('order_payment', 'order_refund') AND (m.type = 'receipt' OR (m.type = 'payment' AND i.code = 'refunds'))
		    AND m.op_date >= ? AND m.op_date < DATE_ADD(?, INTERVAL 1 DAY)`,
		[org.id, from, to]
	);
	const [sets] = await pool.query(
		`SELECT id, party_type, kind, amount, currency, DATE_FORMAT(doc_date, '%Y-%m-%d') AS d, document, description FROM \`${P}settlements\`
		  WHERE id_organization = ? AND doc_date BETWEEN ? AND ? AND ((kind = 'offset' AND party_type = 'client' AND amount < 0) OR (kind = 'writeoff' AND party_type = 'supplier' AND amount > 0))`,
		[org.id, from, to]
	);
	// Частка послуг у замовленні (тип номенклатури послуга / робота, доставка)
	const orders = [...new Set([...pays.map((p) => p.id_order), ...refs.map((r) => r.id_order), ...ops.filter((m) => m.entity === "order" && m.id_entity).map((m) => m.id_entity)].map(Number))];
	const share = new Map();
	for (let i = 0; i < orders.length; i += 1000) {
		const [rows] = await pool.query(
			`SELECT o.id, o.total_shipping, COALESCE(SUM(i.total), 0) AS total, COALESCE(SUM(IF(p.accounting_type IN ('service', 'work'), i.total, 0)), 0) AS services
			   FROM ${T.o} o LEFT JOIN \`${P}orders_items\` i ON i.id_order = o.id LEFT JOIN \`${P}products\` p ON p.id = i.id_product WHERE o.id IN (?) GROUP BY o.id, o.total_shipping`,
			[orders.slice(i, i + 1000)]
		);
		for (const r of rows) {
			const all = D(r.total).plus(r.total_shipping);
			share.set(Number(r.id), all.sign() > 0 ? D(r.services).plus(r.total_shipping).div(all, 8) : D(0));
		}
	}
	// Частка ПДВ у сумі замовлення — з податкового регістру; діє лише в періоди, коли організація — платник ПДВ
	const vatShare = new Map();
	for (let i = 0; i < orders.length; i += 1000) {
		const [rows] = await pool.query(
			`SELECT r.source_id, SUM(r.amount) AS vat, x.total FROM ${T.rg} r JOIN ${T.tx} t ON t.id = r.id_tax AND t.code = 'VAT' AND t.country = 'UA' JOIN ${T.o} x ON x.id = r.source_id
			  WHERE r.source_type = 'order' AND r.direction = 'output' AND r.amount > 0 AND r.source_id IN (?) GROUP BY r.source_id, x.total`,
			[orders.slice(i, i + 1000)]
		);
		for (const r of rows) if (D(r.total).sign() > 0) vatShare.set(Number(r.source_id), money.min(D(r.vat).div(r.total, 10), "1"));
	}
	const vatOf = (idOrder, date) => {
		const p = list.find((x) => x.date_from <= date && (!x.date_to || x.date_to >= date));
		return p && fop.isVat(p.regime) ? vatShare.get(Number(idOrder)) || null : null;
	};
	const typed = (idOrder) => {
		const s = share.get(Number(idOrder)) || D(0);
		return s.sign() <= 0 ? ["goods", "0"] : s.gte(1) ? ["services", "1"] : ["mixed", s.toFixed(8)];
	};
	const out = [];
	const push = async ({ vat, ...x }, amount, currency, rateDate = x.date) => {
		const c = await uah(amount, currency, rateDate);
		if (!c) return;
		const neg = x.kind === "refund";
		out.push({ rate_kind: "base", excluded: null, ...x, description: String(x.description || "").slice(0, 500), amount: neg ? r2(D(c.amount).neg()) : c.amount, currency: c.currency, amount_currency: c.currency === "UAH" ? null : r2(neg ? D(amount).neg() : amount), rate: c.rate, amount_vat: vat && !x.excluded ? r2(D(c.amount).times(vat).times(neg ? -1 : 1)) : "0.00" });
	};
	const keys = paymentKeys(pays);
	for (const [n, p] of pays.entries()) {
		const [income_type, service_share] = typed(p.id_order);
		await push({ source_type: "payment", source_id: Number(p.id), source_ref: keys[n], date: p.d, kind: "income", income_type, service_share, description: p.reference, vat: vatOf(p.id_order, p.d) }, p.amount, p.currency_iso);
	}
	for (const r of refs) {
		const [income_type, service_share] = typed(r.id_order);
		await push({ source_type: "refund", source_id: Number(r.id), source_ref: `${r.id_order}:${r.id}`, date: r.d, kind: "refund", income_type, service_share, description: r.reference, vat: vatOf(r.id_order, r.d) }, r.amount, r.currency_iso, r.paid || r.d);
	}
	for (const m of ops) {
		const back = m.type === "payment";
		const [income_type, service_share] = m.entity === "order" && m.id_entity ? typed(m.id_entity) : ["other", "0"];
		// Продаж власного майна ФОП не є доходом підприємця (п. 292.1); юрособа його включає
		const excluded = back ? null : ITEM_EXCLUDED[m.item] || (m.item === "assets" && org.entity_type === "sole_proprietor" ? "assets" : null) || (m.id_supplier ? "supplier" : m.id_employee ? "other" : null);
		await push({ source_type: "money", source_id: Number(m.id), source_ref: String(m.id), date: m.d, kind: back ? "refund" : "income", income_type, service_share, excluded, description: [m.number, m.client || m.counterparty, m.description].filter(Boolean).join(" · "), vat: m.entity === "order" && m.id_entity ? vatOf(m.id_entity, m.d) : null }, m.amount, m.currency);
	}
	for (const s of sets) {
		const offset = s.kind === "offset";
		if (!offset) {
			// Списана кредиторська заборгованість — дохід платника ПДВ на єдиному податку (п. 292.3) і ФОП на загальній системі
			const p = await fop.profileAt(org.id, s.d);
			if (!p || !(fop.isVat(p.regime) || fop.isGeneral(p.regime))) continue;
		}
		await push({ source_type: offset ? "offset" : "writeoff", source_id: Number(s.id), source_ref: String(s.id), date: s.d, kind: "income", income_type: offset ? "other" : "payables", service_share: "0", rate_kind: offset ? "noncash" : "base", description: [s.document, s.description].filter(Boolean).join(" · ") }, D(s.amount).abs().toString(), s.currency);
	}
	return { rows: out, missing: [...missing] };
}

/* ═══ Оновлення зі збереженням рішень людини ═══ */
const AUTO = ["date", "amount", "amount_vat", "kind", "source_id", "description", "currency", "amount_currency", "rate"];
const CHOICE = ["income_type", "service_share", "rate_kind", "excluded"];
const norm = (k, v) => (v === null || v === undefined || v === "" ? null : ["amount", "amount_currency", "amount_vat"].includes(k) ? D(v).toFixed(2) : ["rate", "service_share"].includes(k) ? D(v).toFixed(8) : k === "date" ? ymd(v) : String(v));
/** Порівняти записи книги з джерелами: { insert, update: [{ id, set }], remove: [id] } */
function plan(rows, existing, fields = { auto: AUTO, choice: CHOICE }) {
	const have = new Map();
	const remove = [];
	for (const e of existing) {
		const k = `${e.source_type}|${e.source_ref}`;
		if (!e.source_ref || have.has(k)) remove.push(Number(e.id));
		else have.set(k, e);
	}
	const insert = [];
	const update = [];
	for (const r of rows) {
		const k = `${r.source_type}|${r.source_ref}`;
		const e = have.get(k);
		if (!e) {
			insert.push(r);
			continue;
		}
		have.delete(k);
		const set = {};
		for (const f of Number(e.is_edited) ? fields.auto : [...fields.auto, ...fields.choice]) if (norm(f, e[f]) !== norm(f, r[f])) set[f] = r[f] === undefined ? null : r[f];
		if (Object.keys(set).length) update.push({ id: Number(e.id), set });
	}
	for (const e of have.values()) remove.push(Number(e.id));
	return { insert, update, remove };
}
/** Записати різницю між джерелами і книгою (таблиця table) за рік */
async function apply(table, org, year, rows, fields) {
	const cols = ["source_type", "source_ref", ...fields.auto, ...fields.choice];
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		// Блокування організації: одночасні оновлення (щоденне і з кнопки) не задвоять записи
		await conn.query(`SELECT id FROM ${T.org} WHERE id = ? FOR UPDATE`, [org.id]);
		const [existing] = await conn.query(`SELECT * FROM ${table} WHERE id_organization = ? AND source_type <> 'manual' AND date BETWEEN ? AND ?`, [org.id, `${year}-01-01`, `${year}-12-31`]);
		const p = plan(rows, existing, fields);
		if (p.remove.length) await conn.query(`DELETE FROM ${table} WHERE id IN (?)`, [p.remove]);
		for (const u of p.update) await conn.query(`UPDATE ${table} SET ? WHERE id = ?`, [u.set, u.id]);
		for (let i = 0; i < p.insert.length; i += 500) {
			const part = p.insert.slice(i, i + 500);
			await conn.query(`INSERT INTO ${table} (id_organization, ${cols.join(", ")}, date_add) VALUES ${part.map(() => `(?, ${cols.map(() => "?").join(", ")}, NOW())`).join(", ")}`, part.flatMap((r) => [org.id, ...cols.map((c) => (r[c] === undefined ? null : r[c]))]));
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
}
/** Оновити автоматичні записи книги доходів за рік */
async function rebuild(org, year) {
	await ensure();
	await require("../../../controllers/finance/money").ready();
	const { rows, missing } = await gather(org, year);
	await apply(T.ib, org, year, rows, { auto: AUTO, choice: CHOICE });
	const n = (t) => rows.filter((r) => r.source_type === t).length;
	return { payments: n("payment"), refunds: rows.filter((r) => r.kind === "refund").length, other: n("money") + n("offset") + n("writeoff"), missing };
}

/* ═══ Записи ═══ */
const num = (v) => {
	const s = String(v === null || v === undefined ? "" : v).replace(/\s/g, "").replace(",", ".");
	if (!s) return null;
	if (!money.isNumeric(s)) throw httpErr(400, "modules.accountingUA.e.amount");
	return D(s).round(2);
};
/** Вид доходу, ставка, виключення: спільне для ручних і автоматичних записів */
function choice(b, amount) {
	const income_type = TYPES.includes(b.income_type) ? b.income_type : "other";
	const rate_kind = RATES.includes(b.rate_kind) ? b.rate_kind : "base";
	return { income_type, rate_kind, ...exclusion(b, amount, EXCLUDED), note: String(b.note || "").trim().slice(0, 500) || null };
}
/** Причина виключення (з переліку reasons) і виключена частина суми */
function exclusion(b, amount, reasons) {
	const excluded = reasons.includes(b.excluded) ? b.excluded : null;
	let part = excluded ? num(b.amount_excluded) : null;
	if (part !== null) {
		if (part.sign() <= 0 || part.gt(D(amount).abs())) throw httpErr(400, "modules.accountingUA.e.excluded_amount");
		if (part.eq(D(amount).abs())) part = null;
	}
	return { excluded, amount_excluded: part === null ? null : part.toFixed(2) };
}
async function save(org, b) {
	await ensure();
	const id = Number(b.id) || 0;
	const [[cur]] = id ? await pool.query(`SELECT * FROM ${T.ib} WHERE id = ? AND id_organization = ?`, [id, org.id]) : [[null]];
	if (id && !cur) throw httpErr(404, "modules.accountingUA.e.not_found");
	if (cur && cur.source_type !== "manual") {
		if (b.reset) {
			await pool.query(`UPDATE ${T.ib} SET is_edited = 0, amount_excluded = NULL, note = NULL WHERE id = ?`, [id]);
			await rebuild(org, Number(ymd(cur.date).slice(0, 4)));
			return { id };
		}
		const c = choice(b, cur.amount);
		// Змішане замовлення: частка послуг лишається з замовлення, інакше — весь запис одного виду
		const service_share = c.income_type === "mixed" ? cur.service_share : c.income_type === "services" ? 1 : 0;
		if (c.income_type === "mixed" && cur.income_type !== "mixed") throw httpErr(400, "modules.accountingUA.e.type");
		await pool.query(`UPDATE ${T.ib} SET ? WHERE id = ?`, [{ ...c, service_share, is_edited: 1 }, id]);
		return { id };
	}
	if (!isDate(b.date)) throw httpErr(400, "modules.accountingUA.e.date");
	const amount = num(b.amount);
	if (amount === null || amount.isZero()) throw httpErr(400, "modules.accountingUA.e.amount");
	const c = choice(b, amount);
	if (c.income_type === "mixed") throw httpErr(400, "modules.accountingUA.e.type");
	const row = { ...c, id_organization: org.id, date: b.date, amount: amount.toFixed(2), kind: amount.sign() < 0 ? "refund" : "other", source_type: "manual", source_id: 0, service_share: c.income_type === "services" ? 1 : 0, description: String(b.description || "").trim().slice(0, 500) || null };
	if (id) {
		await pool.query(`UPDATE ${T.ib} SET ? WHERE id = ?`, [row, id]);
		return { id };
	}
	const [r] = await pool.query(`INSERT INTO ${T.ib} SET ?, date_add = NOW()`, [row]);
	return { id: r.insertId };
}
async function remove(org, id) {
	await ensure();
	await pool.query(`DELETE FROM ${T.ib} WHERE id = ? AND id_organization = ? AND source_type = 'manual'`, [Number(id), org.id]);
	return {};
}

/* ═══ Підсумки ═══ */
/** Визнана сума запису: без ПДВ і виключеної частини */
function recognized(e) {
	const a = D(e.amount).minus(e.amount_vat || 0);
	if (!e.excluded) return a;
	if (e.amount_excluded === null || e.amount_excluded === undefined) return D(0);
	return a.sign() < 0 ? a.plus(e.amount_excluded) : a.minus(e.amount_excluded);
}
/**
 * Підсумки кварталів: дохід, за місяцями, за видами, за ставками. limit — ліміт групи за рік або null: дохід понад ліміт
 * переходить з основної ставки на підвищену (excess) у кварталі, де ліміт перевищено.
 */
function summarize(entries, limit) {
	const zero = (keys) => Object.fromEntries(keys.map((k) => [k, D(0)]));
	const q = [0, 1, 2, 3].map(() => ({ income: D(0), months: [D(0), D(0), D(0)], types: zero(["goods", "services", "free", "payables", "other"]), rates: zero([...RATES, "excess"]), excluded: D(0) }));
	for (const e of entries) {
		const m = Number(e.date.slice(5, 7)) - 1;
		const x = q[Math.floor(m / 3)];
		const a = recognized(e);
		x.excluded = x.excluded.plus(D(e.amount).minus(a));
		x.income = x.income.plus(a);
		x.months[m % 3] = x.months[m % 3].plus(a);
		if (["goods", "services", "mixed"].includes(e.income_type)) {
			const s = a.times(e.service_share || 0).round(2);
			x.types.services = x.types.services.plus(s);
			x.types.goods = x.types.goods.plus(a.minus(s));
		} else x.types[x.types[e.income_type] ? e.income_type : "other"] = x.types[x.types[e.income_type] ? e.income_type : "other"].plus(a);
		x.rates[RATES.includes(e.rate_kind) ? e.rate_kind : "base"] = x.rates[RATES.includes(e.rate_kind) ? e.rate_kind : "base"].plus(a);
	}
	let cum = D(0);
	let base = D(0);
	let excess = D(0);
	for (const x of q) {
		cum = cum.plus(x.income);
		base = base.plus(x.rates.base);
		x.cumulative = cum;
		if (!limit) continue;
		const over = cum.minus(limit);
		const now = money.max("0", money.min(over, base));
		x.rates.excess = now.minus(excess);
		x.rates.base = x.rates.base.minus(x.rates.excess);
		excess = now;
	}
	return q;
}
/** Рівень використання ліміту: 70 / 90 / 100 % */
const limitLevel = (pct) => (pct === null ? null : pct > 100 ? "over" : pct >= 90 ? "danger" : pct >= 70 ? "warning" : "ok");

const GROUP = { single_1: 1, single_2: 2, single_3: 3, single_3_vat: 3, single_4: 4 };
const LIMIT_CODE = { 1: "UA_SINGLE_TAX_LIMIT_G1_MW", 2: "UA_SINGLE_TAX_LIMIT_G2_MW", 3: "UA_SINGLE_TAX_LIMIT_G3_MW" };
/** Фіксовані платежі місяця: єдиний податок груп 1–2, військовий збір груп 1, 2, 4, ЄСВ за себе (мінімальний) */
async function monthly(p, year, m) {
	const start = `${year}-${pad(m)}-01`;
	const jan = `${year}-01-01`;
	const g = GROUP[p.regime] || 0;
	const out = { single: D(0), mil: D(0), esv: D(0) };
	if (!(p.date_from <= monthEnd(start) && (!p.date_to || p.date_to >= start))) return out;
	const mw = await pv("UA_MIN_WAGE", jan);
	if (g === 1 || g === 2) {
		const base = g === 1 ? await pv("UA_LIVING_WAGE_ABLE", jan) : mw;
		const pct = p.single_rate === null ? await pv(`UA_SINGLE_TAX_G${g}_PCT`, start) : D(p.single_rate);
		if (base && pct) out.single = base.times(pct).div(100).round(2);
	}
	if ([1, 2, 4].includes(g) && mw) out.mil = mw.times((await pv("UA_MIL_LEVY_FOP_G124_MW", start)) || 0).div(100).round(2);
	if (p.esv_self) out.esv = D(await pv("UA_MIN_WAGE", start)).times((await pv("UA_ESV", start)) || 0).div(100).round(2);
	return out;
}
/** Ставки 3 групи на дату: основна, підвищена (ФОП — 15 %, юрособа — подвійна), військовий збір */
async function group3Rates(org, regime, date) {
	const base = (await pv(regime === "single_3_vat" ? "UA_SINGLE_TAX_G3_VAT" : "UA_SINGLE_TAX_G3", date)) || D(0);
	const extra = org.entity_type && org.entity_type !== "sole_proprietor" ? base.times(2) : (await pv("UA_SINGLE_TAX_EXTRA", date)) || D(0);
	return { base, extra, mil: (await pv("UA_MIL_LEVY_FOP_G3", date)) || D(0) };
}

/** Записи книги доходів за рік з визнаною сумою */
async function entriesOf(org, year) {
	await ensure();
	const from = `${year}-01-01`;
	const [rows] = await pool.query(`SELECT * FROM ${T.ib} WHERE id_organization = ? AND date BETWEEN ? AND ? ORDER BY date, id`, [org.id, from, `${year}-12-31`]);
	const entries = rows.map((r) => {
		const e = {
			id: Number(r.id), date: ymd(r.date), amount: D(r.amount).toFixed(2), kind: r.kind, source_type: r.source_type, source_id: Number(r.source_id), description: r.description || "", currency: r.currency || "UAH",
			amount_currency: r.amount_currency === null ? null : D(r.amount_currency).toFixed(2), rate: r.rate === null ? null : D(r.rate).round(4).toString(), income_type: r.income_type, service_share: String(r.service_share || 0), rate_kind: r.rate_kind, amount_vat: D(r.amount_vat).toFixed(2),
			excluded: r.excluded || null, amount_excluded: r.amount_excluded === null ? null : D(r.amount_excluded).toFixed(2), is_edited: !!r.is_edited, note: r.note || "",
		};
		return { ...e, recognized: recognized(e).toFixed(2) };
	});
	return entries;
}
/** Книга за рік: записи, квартали з розбивкою за видами й ставками, ліміт групи, податки кварталів (оцінка) */
async function book(org, year) {
	await ensure();
	const from = `${year}-01-01`;
	const entries = await entriesOf(org, year);
	const list = await fop.profiles(org.id);
	const at = (date) => list.find((p) => p.date_from <= date && (!p.date_to || p.date_to >= date)) || null;
	const single = (p) => (p && GROUP[p.regime] ? p : null);
	const profile = single(at(`${year}-12-31`)) || single(at(from)) || at(`${year}-12-31`) || at(from);
	const group = profile ? GROUP[profile.regime] || 0 : 0;
	let limit = null;
	if (LIMIT_CODE[group]) {
		const mw = await pv("UA_MIN_WAGE", from);
		const k = await pv(LIMIT_CODE[group], from);
		if (mw && k) limit = mw.times(k).round(2);
	}
	// Надходження періодів на загальній системі не входять у дохід єдиного податку і ліміт
	const sums = summarize(entries.filter((e) => !fop.isGeneral((at(e.date) || {}).regime || "") || !group), limit);
	const quarters = [];
	for (const [i, x] of sums.entries()) {
		const start = `${year}-${pad(i * 3 + 1)}-01`;
		const end = monthEnd(`${year}-${pad(i * 3 + 3)}-01`);
		const p = at(end) || at(start);
		const g = p ? GROUP[p.regime] || 0 : 0;
		const tax = { single: D(0), extra: D(0), mil: D(0), esv: D(0) };
		const extraIncome = x.rates.noncash.plus(x.rates.forbidden).plus(x.rates.unregistered).plus(x.rates.excess);
		// Профіль міг змінитися всередині кварталу: фіксовані платежі — за профілем кожного місяця
		for (let m = i * 3 + 1; m <= i * 3 + 3; m++) {
			const pm = at(monthEnd(`${year}-${pad(m)}-01`)) || at(`${year}-${pad(m)}-01`);
			if (!pm || !GROUP[pm.regime]) continue;
			const f = await monthly(pm, year, m);
			tax.single = tax.single.plus(f.single);
			tax.mil = tax.mil.plus(f.mil);
			tax.esv = tax.esv.plus(f.esv);
		}
		if (g === 3) {
			const r = await group3Rates(org, p.regime, end);
			tax.single = x.rates.base.times(r.base).div(100).round(2);
			tax.extra = extraIncome.times(r.extra).div(100).round(2);
			tax.mil = x.income.times(r.mil).div(100).round(2);
		} else if (g === 1 || g === 2) tax.extra = extraIncome.times((await pv("UA_SINGLE_TAX_EXTRA", end)) || 0).div(100).round(2);
		const fix = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, r2(v)]));
		quarters.push({
			q: i + 1, income: r2(x.income), months: x.months.map(r2), cumulative: r2(x.cumulative), regime: p ? p.regime : null, types: fix(x.types), rates: fix(x.rates), excluded: r2(x.excluded),
			base_income: r2(x.rates.base), extra_income: r2(extraIncome), single_tax: r2(tax.single), single_extra: r2(tax.extra), military: r2(tax.mil), esv: r2(tax.esv),
		});
	}
	const cum = sums[3].cumulative;
	const used = limit && limit.sign() > 0 ? Number(cum.div(limit).times(100).round(1).toString()) : null;
	return { year: Number(year), profile, entries, quarters, total: r2(cum), limit: limit ? limit.toFixed(2) : null, limit_used_pct: used, limit_level: used !== null && cum.gt(limit) ? "over" : limitLevel(used === null ? null : Math.min(used, 100)) };
}

module.exports = { TYPES, RATES, EXCLUDED, GROUP, converter, paymentKeys, apply, num, exclusion, recognized, entriesOf, rebuild, save, remove, book, monthly, group3Rates, pv, _test: { plan, recognized, summarize, limitLevel } };
