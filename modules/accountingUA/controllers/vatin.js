"use strict";

/**
 * Вхідні ПН / РК (пункт 48): постачальник, зіставлення з надходженнями, податковий кредит у книзі, контроль.
 *
 *  - Постачальник ПН — картка постачальника каталогу: за ІПН платника ПДВ у податковому статусі пов'язаного контрагента
 *    (products_suppliers.id_client → clients_tax_status.vat_number) або за податковим номером картки постачальника.
 *  - Зіставлення з надходженням товарів (складський документ "надходження" того самого постачальника):
 *    автоматично — дата в межах 31 дня від дати ПН і вартість надходження = сума ПН без ПДВ (допуск 1.00);
 *    вручну — у картці вхідної ПН. Одне надходження — одна ПН.
 *  - Проведення (провайдер "ua_vat_in", правила пакета ua_291):
 *      vat_in_credit  — на дату ПН: Дт 644 Кт 631 (ПДВ постачальника; для РК зі зменшенням — навпаки);
 *      vat_in_confirm — коли ПН зареєстрована в ЄРПН: Дт 6412 Кт 644 (податковий кредит) на дату кредиту — вчасно
 *                       зареєстрована — дата ПН, із запізненням — дата реєстрації (п. 198.6 ПКУ, vat.creditDate)
 *                       + рядки "input" податкового регістру ядра за ставками.
 *    Аналітика 631: постачальник і документ-надходження — залишок 631 надходження = вартість + ПДВ.
 *  - Касовий метод (профіль організації): податковий кредит — за датою оплати постачальнику (п. 198.2 ПКУ).
 *    Оплати постачальнику (грошові операції "видача" з постачальником) розподіляються на його зареєстровані вхідні ПН
 *    за датою (FIFO); кожна частка — окремий документ vat_in_confirm на дату пізнішу з оплати й реєстрації.
 *    Неоплачена частина ПН кредиту ще не дає (перевірка in_cash_unpaid).
 *  - Контроль: надходження від постачальника — платника ПДВ на дату надходження без ПН після граничного строку
 *    реєстрації (постачальник не зареєстрував ПН); зареєстровані ПН без надходження (послуги, аванси — для перевірки).
 */
const money = require("../../../helpers/money");
const { pool, P, T, httpErr, isDate, ymd, today, ensure } = require("./db");

const D = (v) => money.D(v || 0);
const r2 = (v) => D(v).round(2).toString();
const SOURCE = "ua_vat_in";
const MATCH_DAYS = 31;
const TOLERANCE = "1.00";
const X = {
	sup: `\`${P}products_suppliers\``,
	mo: `\`${P}money_operations\``,
	sd: `\`${P}products_stock_documents\``,
	si: `\`${P}products_stock_documents_items\``,
	wh: `\`${P}products_warehouses\``,
	ts: `\`${P}clients_tax_status\``,
};
const RATES = [
	["STD", "base_20", "vat_20", "20"],
	["R14", "base_14", "vat_14", "14"],
	["R7", "base_7", "vat_7", "7"],
	["ZERO", "base_0", null, "0"],
	["EXEMPT", "base_exempt", null, null],
];

/* ═══ Постачальник ═══ */
/** Картка постачальника за ІПН платника ПДВ / кодом: { id_supplier, id_client } або null */
async function supplierFor(ipn, code) {
	const v = String(ipn || "").replace(/\D/g, "");
	const c = String(code || "").replace(/\D/g, "");
	if (!v && !c) return null;
	const [[byStatus]] = v
		? await pool.query(
				`SELECT s.id, s.id_client FROM ${X.ts} t JOIN ${X.sup} s ON s.id_client = t.id_client AND s.deleted_at IS NULL
				  WHERE t.vat_number = ? ORDER BY t.date_from IS NULL, t.date_from DESC LIMIT 1`,
				[v]
			)
		: [[null]];
	if (byStatus) return { id_supplier: Number(byStatus.id), id_client: byStatus.id_client ? Number(byStatus.id_client) : null };
	const keys = [v, c].filter(Boolean);
	const [[byNumber]] = await pool.query(`SELECT id, id_client FROM ${X.sup} WHERE deleted_at IS NULL AND REPLACE(tax_number, ' ', '') IN (?) ORDER BY id LIMIT 1`, [keys]);
	return byNumber ? { id_supplier: Number(byNumber.id), id_client: byNumber.id_client ? Number(byNumber.id_client) : null } : null;
}

/** Заповнити постачальника вхідних ПН організації, де його ще немає */
async function resolveParties(idOrg) {
	const [rows] = await pool.query(`SELECT id, party_ipn, party_code FROM ${T.vi} WHERE id_organization = ? AND direction = 'in' AND id_supplier IS NULL LIMIT 5000`, [Number(idOrg)]);
	let n = 0;
	for (const r of rows) {
		const s = await supplierFor(r.party_ipn, r.party_code);
		if (!s) continue;
		await pool.query(`UPDATE ${T.vi} SET id_supplier = ?, id_client = COALESCE(id_client, ?), date_edit = NOW() WHERE id = ?`, [s.id_supplier, s.id_client, r.id]);
		n++;
	}
	return n;
}

/* ═══ Надходження ═══ */
/** Надходження організації (проведені) з вартістю: [{ id, number, external_number, date, id_supplier, supplier, amount }] */
async function receipts(idOrg, where, params) {
	const [rows] = await pool.query(
		`SELECT d.id, d.number, d.external_number, d.date_document, d.id_supplier, s.name AS supplier,
		        (SELECT SUM(i.qty * COALESCE(i.cost_price, 0)) FROM ${X.si} i WHERE i.id_document = d.id) AS amount
		   FROM ${X.sd} d JOIN ${X.wh} w ON w.id = d.id_warehouse LEFT JOIN ${X.sup} s ON s.id = d.id_supplier
		  WHERE d.type = 'receipt' AND d.status = 'posted' AND w.type NOT IN ('consigned', 'custody', 'tolling') AND w.id_organization = ? AND ${where}
		  ORDER BY d.date_document, d.id`,
		[Number(idOrg), ...params]
	);
	return rows.map((r) => ({
		id: Number(r.id),
		number: r.number,
		external_number: r.external_number || "",
		date: ymd(r.date_document),
		id_supplier: r.id_supplier ? Number(r.id_supplier) : null,
		supplier: r.supplier || "",
		amount: r2(r.amount),
	}));
}
const netOf = (inv) => D(inv.total).minus(inv.vat);
const shift = (d, n) => {
	const x = new Date(d + "T00:00:00Z");
	x.setUTCDate(x.getUTCDate() + n);
	return x.toISOString().slice(0, 10);
};

/** Надходження-кандидати для вхідної ПН: той самий постачальник, ±31 день, ще не зіставлені з іншою ПН */
async function candidates(idOrg, id) {
	await ensure();
	const inv = await one(idOrg, id);
	if (!inv.id_supplier) return { rows: [], supplier: false };
	const rows = await receipts(idOrg, `d.id_supplier = ? AND d.date_document BETWEEN ? AND ? AND d.id NOT IN (SELECT id_stock_doc FROM ${T.vi} WHERE id_stock_doc IS NOT NULL AND id <> ?)`, [
		inv.id_supplier,
		shift(inv.date, -MATCH_DAYS),
		shift(inv.date, MATCH_DAYS),
		inv.id,
	]);
	const net = netOf(inv);
	return { supplier: true, rows: rows.map((r) => ({ ...r, exact: D(r.amount).minus(net).abs().lte(TOLERANCE) })) };
}

async function one(idOrg, id) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.vi} WHERE id = ? AND id_organization = ? AND direction = 'in'`, [Number(id), Number(idOrg)]);
	if (!r) throw httpErr(404, "modules.accountingUA.e.not_found");
	return { ...r, id: Number(r.id), date: ymd(r.date), id_supplier: r.id_supplier ? Number(r.id_supplier) : null };
}

/** Зіставити вручну (idDoc = null — зняти зіставлення) */
async function link(idOrg, id, idDoc) {
	await ensure();
	const inv = await one(idOrg, id);
	if (idDoc) {
		const [r] = await receipts(idOrg, "d.id = ?", [Number(idDoc)]);
		if (!r) throw httpErr(404, "modules.accountingUA.e.receipt");
		if (inv.id_supplier && r.id_supplier && r.id_supplier !== inv.id_supplier) throw httpErr(409, "modules.accountingUA.e.receipt_supplier");
		const [[used]] = await pool.query(`SELECT id, number FROM ${T.vi} WHERE id_stock_doc = ? AND id <> ? LIMIT 1`, [r.id, inv.id]);
		if (used) throw httpErr(409, "modules.accountingUA.e.receipt_used", { number: used.number });
		await pool.query(`UPDATE ${T.vi} SET id_stock_doc = ?, id_supplier = COALESCE(id_supplier, ?), matched_by = 'manual', date_edit = NOW() WHERE id = ?`, [r.id, r.id_supplier, inv.id]);
	} else await pool.query(`UPDATE ${T.vi} SET id_stock_doc = NULL, matched_by = NULL, date_edit = NOW() WHERE id = ?`, [inv.id]);
	await enqueue(inv.id);
	return { id: inv.id };
}

/**
 * Автоматичне зіставлення вхідних ПН організації без надходження (за період або всі): постачальник, дата ±31 день,
 * вартість надходження = сума ПН без ПДВ. Неоднозначні випадки (кілька надходжень з такою сумою) лишаються для людини.
 */
async function match(idOrg, from, to) {
	await ensure();
	await resolveParties(idOrg);
	const where = ["id_organization = ?", "direction = 'in'", "kind = 'pn'", "status <> 'cancelled'", "id_stock_doc IS NULL", "id_supplier IS NOT NULL"];
	const p = [Number(idOrg)];
	if (isDate(from)) (where.push("date >= ?"), p.push(from));
	if (isDate(to)) (where.push("date <= ?"), p.push(to));
	const [list] = await pool.query(`SELECT * FROM ${T.vi} WHERE ${where.join(" AND ")} ORDER BY date, id LIMIT 2000`, p);
	let matched = 0;
	let ambiguous = 0;
	for (const x of list) {
		const c = await candidates(idOrg, x.id);
		const exact = c.rows.filter((r) => r.exact);
		if (exact.length !== 1) {
			if (exact.length > 1) ambiguous++;
			continue;
		}
		const [u] = await pool.query(
			`UPDATE ${T.vi} SET id_stock_doc = ?, matched_by = 'auto', date_edit = NOW() WHERE id = ? AND id_stock_doc IS NULL AND NOT EXISTS (SELECT 1 FROM (SELECT id FROM ${T.vi} WHERE id_stock_doc = ?) z)`,
			[exact[0].id, x.id, exact[0].id]
		);
		if (u.affectedRows) (matched++, await enqueue(x.id));
	}
	return { matched, ambiguous, checked: list.length };
}

/* ═══ Проведення ═══ */
async function enqueue(id) {
	await require("../../../controllers/accounting/posting").enqueue(null, SOURCE, Number(id));
}
/** Після імпорту XML: постачальники, зіставлення, черга проведення змінених ПН */
async function afterImport(idOrg, sourceIds) {
	await match(idOrg);
	const ids = (sourceIds || []).filter(Number.isFinite);
	if (!ids.length) return 0;
	const [rows] = await pool.query(`SELECT id FROM ${T.vi} WHERE id_organization = ? AND direction = 'in' AND source_type = 'import' AND source_id IN (?)`, [Number(idOrg), ids]);
	for (const r of rows) await enqueue(r.id);
	return rows.length;
}

let RATE_IDS = null;
async function vatRates() {
	if (!RATE_IDS) {
		const [rows] = await pool.query(`SELECT t.id AS id_tax, r.id AS id_rate, r.code FROM ${T.tx} t JOIN ${T.rt} r ON r.id_tax = t.id WHERE t.code = 'VAT' AND t.country = 'UA'`);
		RATE_IDS = new Map(rows.map((r) => [r.code, { id_tax: Number(r.id_tax), id_rate: Number(r.id_rate) }]));
		if (!RATE_IDS.size) RATE_IDS = null;
	}
	return RATE_IDS || new Map();
}
/** Рядки регістру податкового кредиту за ставками ПН (формат calculate ядра) */
async function calcOf(inv) {
	const ids = await vatRates();
	const lines = [];
	for (const [code, b, v, pct] of RATES) {
		const id = ids.get(code);
		if (!id || D(inv[b]).isZero()) continue;
		lines.push({ key: code.toLowerCase(), rule: null, taxes: [{ ...id, base: D(inv[b]).toString(), amount: v ? D(inv[v]).toString() : "0", rate_value: pct, reverse_charge: false }] });
	}
	return lines.length ? { lines } : null;
}

/** Касовий метод на дату (профіль організації) */
async function cashAt(idOrg, date) {
	const p = await require("./fop").profileAt(idOrg, date);
	return !!(p && p.vat_cash);
}
/**
 * Розподіл оплат постачальнику на його зареєстровані вхідні ПН (FIFO за датою, потім номером):
 * Map(id ПН → [{ date, share }]), share — частка суми ПН (0..1].
 */
async function cashAllocation(idOrg, idSupplier) {
	const [invs] = await pool.query(
		`SELECT id, date, total FROM ${T.vi} WHERE id_organization = ? AND direction = 'in' AND kind = 'pn' AND status = 'registered' AND id_supplier = ? AND total > 0 ORDER BY date, id`,
		[Number(idOrg), Number(idSupplier)]
	);
	const [pays] = await pool.query(
		`SELECT op_date, IF(amount_base > 0, amount_base, amount) AS amount FROM ${X.mo} WHERE id_organization = ? AND id_supplier = ? AND type = 'payment' AND status = 'posted' ORDER BY op_date, id`,
		[Number(idOrg), Number(idSupplier)]
	);
	const out = new Map();
	let pi = 0;
	let left = pays.length ? D(pays[0].amount) : D(0);
	for (const inv of invs) {
		const total = D(inv.total);
		let need = total;
		const parts = [];
		while (need.sign() > 0 && pi < pays.length) {
			if (left.sign() <= 0) {
				pi++;
				left = pi < pays.length ? D(pays[pi].amount) : D(0);
				continue;
			}
			const take = left.lt(need) ? left : need;
			parts.push({ date: ymd(pays[pi].op_date), share: take.div(total, 10) });
			need = need.minus(take);
			left = left.minus(take);
		}
		out.set(Number(inv.id), parts);
	}
	return out;
}

const AMOUNTS = ["base_20", "vat_20", "base_14", "vat_14", "base_7", "vat_7", "base_0", "base_exempt", "vat", "total"];
/**
 * Податковий кредит періоду: [{ inv, date, share, cash, amounts }] — зареєстровані вхідні ПН / РК, що належать періоду
 * за датою кредиту (vat.creditDate); касовий метод — частки за оплатами постачальнику, не раніше права на кредит.
 * РК на зменшення зменшує кредит незалежно від реєстрації.
 */
async function creditRows(idOrg, from, to) {
	await ensure();
	const { creditDate } = require("./vat");
	const [rows] = await pool.query(
		`SELECT * FROM ${T.vi} WHERE id_organization = ? AND direction = 'in' AND (status = 'registered' OR (kind = 'rk' AND vat < 0 AND status <> 'cancelled')) AND date <= ? ORDER BY date, id`,
		[Number(idOrg), to]
	);
	const inPeriod = (d) => d >= from && d <= to;
	const cashOf = new Map();
	const alloc = new Map();
	const out = [];
	const pick = (x, k) => Object.fromEntries(AMOUNTS.map((c) => [c, k === null ? r2(x[c]) : D(x[c]).times(k).round(2).toString()]));
	for (const r of rows) {
		const x = { ...r, id: Number(r.id), date: ymd(r.date), reg_date: ymd(r.reg_date) };
		const right = creditDate(x);
		if (right > to) continue;
		if (!cashOf.has(x.date)) cashOf.set(x.date, x.kind === "pn" && (await cashAt(idOrg, x.date)));
		if (x.kind === "pn" && cashOf.get(x.date)) {
			if (!x.id_supplier) continue;
			const s = Number(x.id_supplier);
			if (!alloc.has(s)) alloc.set(s, await cashAllocation(idOrg, s));
			for (const p of alloc.get(s).get(x.id) || []) {
				const d = p.date > right ? p.date : right;
				if (inPeriod(d)) out.push({ inv: x, date: d, share: p.share, cash: true, amounts: pick(x, p.share) });
			}
		} else if (inPeriod(right)) out.push({ inv: x, date: right, share: D(1), cash: false, amounts: pick(x, null) });
	}
	return out;
}

/** Використання придбаного (ст. 198.5, 199 ПКУ) і ознака необоротних активів вхідної ПН */
const USAGE = ["taxable", "mixed", "exempt", "notobj", "nonbiz"];
async function setUsage(idOrg, id, b) {
	await ensure();
	const inv = await one(idOrg, id);
	if (!USAGE.includes(b.usage_kind)) throw httpErr(400, "modules.accountingUA.e.usage");
	await pool.query(`UPDATE ${T.vi} SET usage_kind = ?, is_fixed = ?, date_edit = NOW() WHERE id = ?`, [b.usage_kind, b.is_fixed ? 1 : 0, inv.id]);
	return { id: inv.id };
}

function scaleCalc(calc, k) {
	return { lines: calc.lines.map((l) => ({ ...l, taxes: l.taxes.map((t) => ({ ...t, base: D(t.base).times(k).round(2).toString(), amount: D(t.amount).times(k).round(2).toString() })) })) };
}
/** Перепровести вхідні ПН періоду (касовий метод: змінились оплати постачальникам) */
async function repostPeriod(idOrg, from, to) {
	await ensure();
	const [rows] = await pool.query(`SELECT id FROM ${T.vi} WHERE id_organization = ? AND direction = 'in' AND status = 'registered' AND date <= ?`, [Number(idOrg), to]);
	for (const r of rows) await enqueue(r.id);
	return rows.length;
}

async function load(id) {
	await ensure();
	const [[x]] = await pool.query(`SELECT * FROM ${T.vi} WHERE id = ? AND direction = 'in'`, [Number(id)]);
	if (!x || x.status === "cancelled") return [];
	const vat = D(x.vat);
	if (vat.isZero()) return [];
	const date = ymd(x.date);
	const doc = {
		id: Number(x.id),
		number: x.number,
		kind: x.kind,
		supplier: Number(x.id_supplier) || 0,
		receipt: Number(x.id_stock_doc) || 0,
		vat: vat.abs().round(2).toString(),
		sign: vat.sign() < 0 ? -1 : 1,
		total: r2(x.total),
	};
	const description = `${x.kind === "rk" ? "РК" : "ПН"} ${x.number} · ${x.party_name || x.party_ipn}`;
	const out = [{ doc_type: "vat_in_credit", ref: String(x.id), id_organization: Number(x.id_organization), date, date_doc: date, description, vars: { doc } }];
	if (x.status === "registered" && x.kind === "pn" && x.id_supplier && (await cashAt(Number(x.id_organization), date))) {
		// Касовий метод: кредит частками за оплатами постачальнику, не раніше реєстрації
		const regDate = require("./vat").creditDate(x);
		const parts = (await cashAllocation(Number(x.id_organization), Number(x.id_supplier))).get(Number(x.id)) || [];
		const full = await calcOf(x);
		parts.forEach((p, n) => {
			const part = { ...doc, vat: vat.abs().times(p.share).round(2).toString() };
			out.push({
				doc_type: "vat_in_confirm",
				ref: `${x.id}:reg:${n + 1}`,
				id_organization: Number(x.id_organization),
				date: p.date > regDate ? p.date : regDate,
				date_doc: date,
				description: `${description} · ${p.share.times(100).round(2).toString()}%`,
				vars: { doc: part },
				tax: full ? { direction: "input", calc: scaleCalc(full, p.share), party: { type: "supplier", id: doc.supplier || null, country: "UA" }, currency: "UAH", k: "1", sign: 1 } : null,
			});
		});
		return out;
	}
	if (x.status === "registered" || (x.kind === "rk" && vat.sign() < 0)) {
		const reg = require("./vat").creditDate(x);
		const calc = await calcOf(x);
		out.push({
			doc_type: "vat_in_confirm",
			ref: `${x.id}:reg`,
			id_organization: Number(x.id_organization),
			date: reg,
			date_doc: date,
			description,
			vars: { doc },
			tax: calc ? { direction: "input", calc, party: { type: "supplier", id: doc.supplier || null, country: "UA" }, currency: "UAH", k: "1", sign: 1 } : null,
		});
	}
	return out;
}
async function listIds(from, to, idOrg) {
	const [rows] = await pool.query(`SELECT id FROM ${T.vi} WHERE direction = 'in' AND date >= ? AND date <= ?${idOrg ? " AND id_organization = ?" : ""}`, idOrg ? [from, to, idOrg] : [from, to]);
	return rows.map((r) => Number(r.id));
}
function registerProvider() {
	require("../../../controllers/accounting/posting").registerProvider(SOURCE, { docTypes: ["vat_in_credit", "vat_in_confirm"], load, list: listIds });
}

/* ═══ Контроль ═══ */
/**
 * Рядки перевірок (формат checks): in_missing — надходження від платника ПДВ без ПН після граничного строку;
 * in_unmatched — зареєстрована ПН без надходження.
 */
async function checksIn(idOrg, from, to) {
	await ensure();
	const out = [];
	const now = today();
	const clientAcc = require("../../../controllers/clients/accounting");
	const { deadline } = require("./vat");
	const list = await receipts(idOrg, `d.date_document BETWEEN ? AND ? AND d.id_supplier IS NOT NULL AND d.id NOT IN (SELECT id_stock_doc FROM ${T.vi} WHERE id_stock_doc IS NOT NULL AND status <> 'cancelled')`, [from, to]);
	if (list.length) {
		const [sups] = await pool.query(`SELECT id, id_client FROM ${X.sup} WHERE id IN (?) AND id_client IS NOT NULL`, [[...new Set(list.map((r) => r.id_supplier))]]);
		const clientOf = new Map(sups.map((s) => [Number(s.id), Number(s.id_client)]));
		for (const r of list) {
			const idClient = clientOf.get(r.id_supplier);
			if (!idClient) continue;
			const dl = deadline(r.date);
			if (dl >= now) continue;
			const st = await clientAcc.statusAt(idClient, r.date).catch(() => null);
			if (!st || !st.vat_payer) continue;
			out.push({ level: "warning", code: "in_missing", number: r.external_number || r.number, date: r.date, deadline: dl, name: r.supplier });
		}
	}
	// Касовий метод: зареєстровані вхідні ПН, ще не оплачені постачальнику повністю — кредит лише на оплачену частку
	if (await cashAt(idOrg, to)) {
		const [sups] = await pool.query(
			`SELECT DISTINCT id_supplier FROM ${T.vi} WHERE id_organization = ? AND direction = 'in' AND kind = 'pn' AND status = 'registered' AND id_supplier IS NOT NULL AND date BETWEEN ? AND ?`,
			[Number(idOrg), from, to]
		);
		for (const s of sups) {
			const alloc = await cashAllocation(idOrg, s.id_supplier);
			const [invs] = await pool.query(`SELECT id, number, date, party_name FROM ${T.vi} WHERE id IN (?) AND date BETWEEN ? AND ?`, [[...alloc.keys(), 0], from, to]);
			for (const v of invs) {
				const paid = (alloc.get(Number(v.id)) || []).reduce((a, p) => a.plus(p.share), D(0));
				if (paid.lt("0.9999")) out.push({ level: "info", code: "in_cash_unpaid", id: Number(v.id), number: v.number, date: ymd(v.date), name: v.party_name || "", pct: paid.times(100).round(0).toString() });
			}
		}
	}
	const [free] = await pool.query(
		`SELECT number, date, party_name FROM ${T.vi} WHERE id_organization = ? AND direction = 'in' AND kind = 'pn' AND status = 'registered' AND id_stock_doc IS NULL AND date BETWEEN ? AND ? ORDER BY date LIMIT 200`,
		[Number(idOrg), from, to]
	);
	for (const x of free) out.push({ level: "info", code: "in_unmatched", number: x.number, date: ymd(x.date), name: x.party_name || "" });
	return out;
}

/** Вхідні ПН, зіставлені з надходженнями: [{ id_document, number, date, vat, registered, state, url }] */
async function forReceipts({ id_organization, documents }) {
	await ensure();
	const [rows] = await pool.query(`SELECT id_stock_doc, number, date, vat, status, reg_date FROM ${T.vi} WHERE id_organization = ? AND direction = 'in' AND status <> 'cancelled' AND id_stock_doc IN (?) ORDER BY date, id`, [Number(id_organization), documents.length ? documents : [0]]);
	return rows.map((r) => ({ id_document: Number(r.id_stock_doc), number: r.number, date: ymd(r.date), vat: r2(r.vat), registered: r.status === "registered", state: r.status, url: "/modules/accountingUA/taxes/" }));
}

module.exports = { forReceipts, SOURCE, supplierFor, resolveParties, receipts, candidates, link, match, afterImport, load, registerProvider, checksIn, creditRows, setUsage, USAGE, calcOf, repostPeriod, cashAllocation, _test: { calcOf, netOf, scaleCalc } };
