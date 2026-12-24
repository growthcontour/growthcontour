"use strict";

/**
 * UA4. ПДВ.
 *  - Перша подія (п. 187.1 ПКУ): зобов'язання — на дату відвантаження або оплати, що сталася раніше.
 *    Джерело — податковий регістр ядра (рядки ПДВ продажів і повернень) і оплати замовлень:
 *      оплата до відвантаження ≥ суми → одна ПН на дату оплати; часткова → ПН на аванс + ПН на решту при відвантаженні;
 *      оплата без відвантаження (регістру ще немає) → ПН на аванс за основною ставкою (позначка "перевірити ставку").
 *    Повернення → РК до ПН замовлення.
 *  - Реєстр ПН / РК: вихідні (створюються з подій) і вхідні (імпорт XML з Кабінету / M.E.Doc). Нумерація — окремо ПН і РК, за рік.
 *  - Покупець без ІПН платника ПДВ → ПН "неплатнику": ІПН 100000000000, тип причини 02, не надається покупцю.
 *  - Граничний строк реєстрації: воєнний стан і 6 місяців після нього (п. 89 підрозд. 2 розд. XX ПКУ, документи з 16.01.2023) —
 *    складена 1–15 числа → до 5 числа наступного місяця, 16-го і пізніше → до 18 числа наступного; інакше п. 201.10 —
 *    до кінця місяця і до 15 числа наступного. Дата завершення воєнних строків — WAR_TERMS.to.
 *  - XML за схемами ДПС (J1201016 — ПН, J1201216 — РК), імпорт квитанцій (зареєстровано / зупинено / відмова).
 *  - Таблиця даних платника, перевірки, контроль ПДВ за місяць, коефіцієнт ст. 199 (частка оподатковуваних операцій).
 * Змінювати можна лише чернетки; надіслані й зареєстровані — тільки статус і квитанція.
 */
const money = require("../../../helpers/money");
const validators = require("./validators");
const { pool, T, httpErr, isDate, ymd, pad, monthEnd, monthDay, today, ensure } = require("./db");

const D = (v) => money.D(v || 0);
const r2 = (v) => D(v).round(2).toString();
const RATE_COL = { STD: "20", R14: "14", R7: "7", ZERO: "0", EXEMPT: "exempt", NOT_OBJECT: null };
const NON_PAYER_IPN = "100000000000";
/** Умовний ІПН покупця у ПН на зобов'язання за п. 198.5 і 199.1 ПКУ (п. 11 Порядку № 1307) */
const COMP_IPN = "600000000000";
/** Умовні ІПН: неплатник, експорт, ліквідація / невиробничі, послуги нерезидента, п. 198.5 / 199.1 */
const SPECIAL_IPNS = [NON_PAYER_IPN, "200000000000", "300000000000", "400000000000", "500000000000", COMP_IPN];
const ipnOk = (v) => SPECIAL_IPNS.includes(String(v)) || validators.vatIpn(v);
const STATUSES = ["draft", "ready", "sent", "registered", "blocked", "rejected", "cancelled"];
const EDITABLE = ["draft", "ready"];

/** РК зі зменшенням суми ПДВ платнику реєструє покупець (п. 192.1 ПКУ); неплатнику — продавець */
const buyerRegisters = (kind, vat, ipn) => (kind === "rk" && D(vat).sign() < 0 && String(ipn || "") && !SPECIAL_IPNS.includes(String(ipn)) ? 1 : 0);
/** Воєнні строки реєстрації (п. 89 підрозд. 2 розд. XX ПКУ): діють для документів з цієї дати; to — останній день дії (null — діють) */
const WAR_TERMS = { from: "2023-01-16", to: null };
const warTime = (date) => date >= WAR_TERMS.from && (!WAR_TERMS.to || date <= WAR_TERMS.to);
/** Строк реєстрації РК покупцем від отримання, календарних днів: 18 (воєнні строки) або 15 */
const buyerDays = (date) => (warTime(date) ? 18 : 15);
/** Граничний строк реєстрації ПН / РК */
function deadline(date) {
	const first = Number(date.slice(8, 10)) <= 15;
	if (warTime(date)) return monthDay(date, 1, first ? 5 : 18);
	return first ? monthEnd(date) : monthDay(date, 1, 15);
}

/** Покупець замовлення: назва, ІПН платника ПДВ, ЄДРПОУ / РНОКПП */
/**
 * Покупець на дату операції: податковий статус контрагента на цю дату (Клієнти → картка → Облік) має перевагу —
 * не платник ПДВ на дату — ПН на неплатника; платник — ІПН зі статусу або з реквізитів. Без статусу — як раніше,
 * за наявністю ІПН платника ПДВ у реквізитах.
 */
async function buyer(idClient, date) {
	if (!idClient) return { id: null, name: "", ipn: "", code: "", status: null };
	const [[c]] = await pool.query(`SELECT id, display_name FROM ${T.cl} WHERE id = ?`, [idClient]);
	const [ids] = await pool.query(`SELECT t.code, i.value_normalized AS v FROM ${T.cid} i JOIN ${T.idt} t ON t.id = i.id_identifier_type WHERE i.id_client = ?`, [idClient]);
	const m = Object.fromEntries(ids.map((x) => [x.code, x.v]));
	const st = await require("../../../controllers/clients/accounting").statusAt(idClient, date).catch(() => null);
	let ipn = m.vat_ua || "";
	if (st) ipn = st.vat_payer ? String(st.vat_number || ipn).replace(/\D/g, "") : "";
	return { id: Number(idClient), name: c ? c.display_name : "", ipn, code: m.edrpou || m.ipn || "", status: st };
}

/** Сума рядків регістру за ставками: { base_20, vat_20, …, base_0, base_exempt, total, vat } */
function sums(rows, k) {
	const s = { base_20: D(0), vat_20: D(0), base_14: D(0), vat_14: D(0), base_7: D(0), vat_7: D(0), base_0: D(0), base_exempt: D(0) };
	for (const r of rows) {
		const col = RATE_COL[r.rate];
		if (col === null || col === undefined) continue;
		const b = D(r.base).times(k);
		const v = D(r.amount).times(k);
		if (col === "exempt") s.base_exempt = s.base_exempt.plus(b);
		else if (col === "0") s.base_0 = s.base_0.plus(b);
		else ((s["base_" + col] = s["base_" + col].plus(b)), (s["vat_" + col] = s["vat_" + col].plus(v)));
	}
	const vat = s.vat_20.plus(s.vat_14).plus(s.vat_7);
	const base = s.base_20.plus(s.base_14).plus(s.base_7).plus(s.base_0).plus(s.base_exempt);
	const out = {};
	for (const [kk, v] of Object.entries(s)) out[kk] = r2(v);
	out.vat = r2(vat);
	out.total = r2(base.plus(vat));
	return out;
}
const subtract = (a, b) => {
	const out = {};
	for (const k of Object.keys(a)) out[k] = r2(D(a[k]).minus(b[k] || 0));
	return out;
};

/** Рядки ПН, пропорційні частці оплати k (касовий метод): кількість зберігається, база, ПДВ і ціна — частка */
function scaleLines(lines, k) {
	return lines.map((l) => {
		const base = D(l.base).times(k).round(2);
		const qty = D(l.qty);
		return { ...l, base: r2(base), vat: r2(D(l.vat).times(k).round(2)), price: qty.sign() > 0 ? base.div(qty, 6).round(6).toString() : base.toString() };
	});
}
/** Сума кількох наборів сум ПН */
function addSums(list) {
	const out = {};
	for (const s of list) for (const [k, v] of Object.entries(s)) out[k] = D(out[k] || 0).plus(v || 0);
	for (const k of Object.keys(out)) out[k] = r2(out[k]);
	return out;
}
/** Рядки зведеної ПН: однакові товар, коди, одиниця, ставка й ціна об'єднуються (кількість, база й ПДВ додаються) */
function mergeLines(lines) {
	const map = new Map();
	for (const l of lines) {
		const k = [l.name, l.kind, l.uktzed, l.dkpp, l.unit_code, l.rate, l.price].join("|");
		const e = map.get(k);
		if (!e) map.set(k, { ...l });
		else {
			e.qty = D(e.qty).plus(l.qty).toString();
			e.base = r2(D(e.base).plus(l.base));
			e.vat = r2(D(e.vat).plus(l.vat));
		}
	}
	return [...map.values()];
}

/** Власні дані платника: покупець у ПН на перевищення бази (п. 15 Порядку № 1307) і на п. 198.5 / 199.1 */
async function ownParty(idOrg) {
	const [[o]] = await pool.query(
		`SELECT COALESCE(NULLIF(o.name_full, ''), o.name_short) AS name, MAX(CASE WHEN t.code = 'vat_ua' THEN i.value_normalized END) AS ipn
		   FROM ${T.org} o LEFT JOIN ${T.oid} i ON i.id_organization = o.id LEFT JOIN ${T.idt} t ON t.id = i.id_identifier_type WHERE o.id = ? GROUP BY o.id`,
		[Number(idOrg)]
	);
	return { name: (o && o.name) || "", ipn: (o && o.ipn) || "" };
}

/**
 * Період, у якому видана ПН / РК впливає на зобов'язання: ПН і РК на збільшення — дата складання (реєстрація не потрібна);
 * РК на зменшення — лише після реєстрації (п. 192.1): вчасно зареєстрований — дата складання, із запізненням — дата реєстрації.
 */
function outDate(x) {
	const date = ymd(x.date);
	if (x.status === "cancelled") return null;
	if (x.kind !== "rk" || D(x.vat).sign() > 0 || (D(x.vat).isZero() && D(x.total).sign() >= 0)) return date;
	if (x.status !== "registered") return null;
	const reg = ymd(x.reg_date);
	const sent = ymd(x.sent_date);
	const limit = Number(x.buyer_registers) && sent ? require("./db").addDays(sent, buyerDays(date)) : deadline(date);
	return !reg || reg <= limit ? date : reg;
}
/**
 * Період податкового кредиту зареєстрованої вхідної ПН / РК (п. 198.6): вчасно зареєстрована — дата складання, із запізненням —
 * дата реєстрації; РК на зменшення зменшує кредит на дату складання незалежно від реєстрації (п. 192.1.1).
 */
function creditDate(x) {
	const date = ymd(x.date);
	const reg = ymd(x.reg_date);
	if (x.kind === "rk" && D(x.vat).sign() < 0) return date;
	return !reg || reg <= deadline(date) ? date : reg;
}
/** Видані ПН / РК, що впливають на зобов'язання періоду (записи реєстру з датою впливу effective) */
async function outRows(idOrg, from, to) {
	await ensure();
	const [rows] = await pool.query(
		`SELECT * FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND status <> 'cancelled' AND date <= ? AND (date >= ? OR reg_date >= ?) ORDER BY date, id`,
		[Number(idOrg), to, from, from]
	);
	return rows.map((r) => ({ ...shape(r), effective: outDate(r) })).filter((r) => r.effective && r.effective >= from && r.effective <= to);
}

/** Наступний номер ПН / РК організації за рік */
async function nextNumber(idOrg, kind, date) {
	const [[r]] = await pool.query(
		`SELECT MAX(CAST(number AS UNSIGNED)) AS n FROM ${T.vi} WHERE id_organization = ? AND kind = ? AND direction = 'out' AND YEAR(date) = ? AND number REGEXP '^[0-9]+$'`,
		[idOrg, kind, Number(date.slice(0, 4))]
	);
	return String((Number(r && r.n) || 0) + 1);
}

/** Створити / оновити чернетку вихідної ПН або РК (надіслані, зареєстровані та виправлені вручну не змінюються — розбіжність показує звірка) */
async function upsertOut(idOrg, doc) {
	const [[old]] = await pool.query(`SELECT id, status, number, is_edited FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND source_type = ? AND source_id = ? AND source_part = ?`, [
		idOrg,
		doc.source_type,
		doc.source_id,
		doc.source_part,
	]);
	if (old && (!EDITABLE.includes(old.status) || Number(old.is_edited))) return { id: Number(old.id), kept: true };
	const row = {
		id_organization: idOrg,
		kind: doc.kind,
		direction: "out",
		date: doc.date,
		id_parent: doc.id_parent || null,
		reason_type: doc.reason_type || "",
		summary_code: doc.summary_code || null,
		not_issued: doc.not_issued ? 1 : 0,
		party_name: String(doc.party_name || "").slice(0, 255),
		party_ipn: doc.party_ipn || "",
		party_code: doc.party_code || "",
		id_client: doc.id_client || null,
		source_type: doc.source_type,
		source_id: doc.source_id,
		source_part: doc.source_part,
		first_event: doc.first_event || "",
		...doc.sums,
		lines: JSON.stringify(doc.lines || []),
		source_orders: doc.source_orders ? JSON.stringify(doc.source_orders) : null,
		buyer_registers: buyerRegisters(doc.kind, doc.sums && doc.sums.vat, doc.party_ipn),
		deadline: deadline(doc.date),
		note: doc.note || null,
	};
	if (old) {
		await pool.query(`UPDATE ${T.vi} SET ?, date_edit = NOW() WHERE id = ?`, [row, old.id]);
		await touched({ ...row, id: Number(old.id) });
		return { id: Number(old.id), updated: true };
	}
	row.number = await nextNumber(idOrg, doc.kind, doc.date);
	const [r] = await pool.query(`INSERT INTO ${T.vi} SET ?, status = 'draft', date_add = NOW(), date_edit = NOW()`, [row]);
	await touched({ ...row, id: r.insertId });
	return { id: r.insertId, created: true };
}
/** Видалити чернетки, що більше не утворюються; їх проведення сторнуються. Повертає кількість */
async function dropDrafts(idOrg, where, params) {
	const [rows] = await pool.query(`SELECT id, direction, source_type FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND status = 'draft' AND ${where}`, [idOrg, ...params]);
	if (!rows.length) return 0;
	await pool.query(`DELETE FROM ${T.vi} WHERE id IN (?)`, [rows.map((x) => x.id)]);
	for (const x of rows) await touched(x);
	return rows.length;
}

/**
 * Сформувати вихідні ПН / РК за період з першої події.
 * Охоплює замовлення організації з рядками ПДВ у регістрі або з оплатами в періоді.
 */
async function build(idOrg, from, to) {
	await ensure();
	if (!isDate(from) || !isDate(to) || from > to) throw httpErr(400, "modules.accountingUA.e.date");
	const fop = require("./fop");
	// Порядок складання ПН з профілю на дату; зведена за місяць — період розширюється до цілих місяців,
	// щоб зведена ПН охоплювала всі постачання покупцю за місяць, а не лише частину
	const modeCache = new Map();
	const modeAt = async (d) => {
		if (!modeCache.has(d)) {
			const p = await fop.profileAt(idOrg, d);
			modeCache.set(d, { payers: p ? p.pn_payers : "order", nonpayers: p ? p.pn_nonpayers : "order", cash: !!(p && p.vat_cash) });
		}
		return modeCache.get(d);
	};
	if ((await fop.profiles(idOrg)).some((p) => p.pn_payers === "monthly" && p.date_from <= to && (!p.date_to || p.date_to >= from))) {
		from = from.slice(0, 8) + "01";
		to = monthEnd(to);
	}
	const [regs] = await pool.query(
		`SELECT r.source_id, r.doc_ref, r.line_key, rt.code AS rate, DATE_FORMAT(r.date_event, '%Y-%m-%d') AS d, r.base_base AS base, r.amount_base AS amount
		   FROM ${T.rg} r JOIN ${T.tx} t ON t.id = r.id_tax AND t.code = 'VAT' JOIN ${T.rt} rt ON rt.id = r.id_rate
		  WHERE r.id_organization = ? AND r.source_type = 'order' AND r.direction = 'output'
		    AND r.source_id IN (
		      SELECT x.source_id FROM ${T.rg} x WHERE x.id_organization = ? AND x.source_type = 'order' AND x.date_event BETWEEN ? AND ?
		      UNION SELECT p.id_order FROM ${T.op} p JOIN ${T.o} o ON o.id = p.id_order WHERE o.id_organization = ? AND p.paid_at IS NOT NULL AND DATE(p.paid_at) BETWEEN ? AND ?)`,
		[idOrg, idOrg, from, to, idOrg, from, to]
	);
	const [paidOnly] = await pool.query(
		`SELECT DISTINCT p.id_order FROM ${T.op} p JOIN ${T.o} o ON o.id = p.id_order
		  WHERE o.id_organization = ? AND o.deleted_at IS NULL AND p.paid_at IS NOT NULL AND DATE(p.paid_at) BETWEEN ? AND ?`,
		[idOrg, from, to]
	);
	const byOrder = new Map();
	for (const r of regs) {
		const id = Number(r.source_id);
		if (!byOrder.has(id)) byOrder.set(id, []);
		byOrder.get(id).push(r);
	}
	for (const p of paidOnly) if (!byOrder.has(Number(p.id_order))) byOrder.set(Number(p.id_order), []);
	const stat = { created: 0, updated: 0, kept: 0, removed: 0, orders: byOrder.size };
	const count = (r) => (r.created ? stat.created++ : r.updated ? stat.updated++ : stat.kept++);

	// 1. Частини ПН з першої події кожного замовлення (ще без групування) і повернення
	const parts = [];
	const refunds = [];
	const excessParts = [];
	const excessNone = [];
	for (const [idOrder, rows] of byOrder) {
		const [[o]] = await pool.query(`SELECT id, reference, id_client, id_client_org, total_base, total, currency_iso, deleted_at, is_canceled FROM ${T.o} WHERE id = ?`, [idOrder]);
		if (!o || o.deleted_at) continue;
		// Статус покупця — на дату першої події (продаж або перша оплата)
		const firstDate = [...rows.map((r) => r.d)].sort()[0] || null;
		const b = await buyer(Number(o.id_client_org) || null, firstDate);
		const party = b.ipn && validators.vatIpn(b.ipn) ? { party_name: b.name, party_ipn: b.ipn, party_code: b.code, id_client: b.id } : { party_name: b.name || "", party_ipn: NON_PAYER_IPN, party_code: "", id_client: b.id, reason_type: "02", not_issued: 1 };
		const sale = rows.filter((r) => String(r.doc_ref).startsWith("order_sale:"));
		const saleDate = sale.length ? sale.map((r) => r.d).sort()[0] : null;
		const [pays] = await pool.query(
			`SELECT id, DATE_FORMAT(paid_at, '%Y-%m-%d') AS d, IF(amount_base > 0, amount_base, amount) AS amount FROM ${T.op} WHERE id_order = ? AND paid_at IS NOT NULL AND status IN ('paid', 'partially_refunded', 'refunded') ORDER BY paid_at, id`,
			[idOrder]
		);
		const before = pays.filter((p) => !saleDate || p.d < saleDate);
		const prepaid = before.reduce((a, p) => a.plus(p.amount), D(0));
		const lines = await itemLines(idOrder, sale);
		const add = (x) => parts.push({ idOrder, ref: o.reference, party, ...x });
		// База не нижче ціни придбання (п. 188.1 ПКУ): ПН на суму перевищення, тип причини 15, не видається покупцю
		const excess = sale.length && !Number(o.is_canceled) ? await minBaseExcess(idOrder, sale) : null;
		if (excess) excessParts.push({ idOrder, ref: o.reference, date: saleDate, ...excess });
		else if (sale.length) excessNone.push(idOrder);
		// Касовий метод: перша подія — завжди надходження коштів; ПН на кожну оплату (частина c1, c2, …)
		const cash = (await modeAt(pays.length ? pays[0].d : firstDate || from)).cash;
		stat.removed += await dropDrafts(idOrg, `source_type = 'order' AND source_id = ? AND ${cash ? "source_part IN ('full', 'pay', 'ship')" : "source_part LIKE 'c%'"}`, [idOrder]);
		if (cash) {
			const full = sale.length ? sums(sale, 1) : null;
			pays.forEach((p, i) => {
				if (D(p.amount).sign() <= 0) return;
				if (full && D(full.total).sign() > 0) {
					const k = D(p.amount).div(full.total, 10);
					add({ date: p.d, part: `c${i + 1}`, first_event: "payment", sums: sums(sale, k), lines: scaleLines(lines, k), note: o.reference });
				} else {
					const vat = D(p.amount).times(20).div(120).round(2);
					const sm = { base_20: r2(D(p.amount).minus(vat)), vat_20: r2(vat), base_14: "0", vat_14: "0", base_7: "0", vat_7: "0", base_0: "0", base_exempt: "0", vat: r2(vat), total: r2(p.amount) };
					add({ date: p.d, part: `c${i + 1}`, first_event: "payment", sums: sm, lines: [advanceLine(o.reference, sm)], note: "check_rate" });
				}
			});
		} else if (sale.length) {
			const full = sums(sale, 1);
			if (prepaid.sign() > 0 && prepaid.gte(full.total)) add({ date: before[0].d, part: "full", first_event: "payment", sums: full, lines, note: o.reference });
			else if (prepaid.sign() > 0) {
				const k = prepaid.div(full.total, 10);
				const adv = sums(sale, k);
				add({ date: before[0].d, part: "pay", first_event: "payment", sums: adv, lines: [advanceLine(o.reference, adv)], note: o.reference });
				add({ date: saleDate, part: "ship", first_event: "shipment", sums: subtract(full, adv), lines, note: o.reference });
			} else add({ date: saleDate, part: "full", first_event: "shipment", sums: full, lines, note: o.reference });
		} else if (prepaid.sign() > 0) {
			// Аванс без відвантаження (і для скасованого замовлення — до повернення коштів): ПДВ у сумі за основною ставкою (20/120); ставку перевіряє бухгалтер
			const vat = prepaid.times(20).div(120).round(2);
			const sm = { base_20: r2(prepaid.minus(vat)), vat_20: r2(vat), base_14: "0", vat_14: "0", base_7: "0", vat_7: "0", base_0: "0", base_exempt: "0", vat: r2(vat), total: r2(prepaid) };
			add({ date: before[0].d, part: "pay", first_event: "payment", sums: sm, lines: [advanceLine(o.reference, sm)], note: "check_rate" });
		}
		// Повернення авансу до відвантаження: рядків регістру немає — РК на суму повернення за ставкою авансу
		if (!sale.length && prepaid.sign() > 0) {
			const [back] = await pool.query(`SELECT id, DATE_FORMAT(date_add, '%Y-%m-%d') AS d, IF(amount_base > 0, amount_base, amount) AS amount FROM ${T.or} WHERE id_order = ? AND amount > 0 ORDER BY date_add, id`, [idOrder]);
			let left = prepaid;
			for (const x of back) {
				const a = D(x.amount).gt(left) ? left : D(x.amount);
				if (a.sign() <= 0) break;
				left = left.minus(a);
				const vat = a.times(20).div(120).round(2);
				refunds.push({ idOrder, rid: Number(x.id), ref: o.reference, party, rows: [{ d: x.d, rate: "STD", base: a.minus(vat).neg().round(2).toString(), amount: vat.neg().toString() }] });
			}
		}
		const byRefund = new Map();
		for (const r of rows.filter((x) => String(x.doc_ref).startsWith("order_refund:"))) {
			const rid = Number(String(r.doc_ref).split(":")[1]);
			if (!byRefund.has(rid)) byRefund.set(rid, []);
			byRefund.get(rid).push(r);
		}
		for (const [rid, rr] of byRefund) refunds.push({ idOrder, rid, ref: o.reference, party, rows: rr });
	}

	// 2. Групування за порядком складання: зведена за день (неплатники), зведена за місяць (один покупець — платник)
	const groups = new Map();
	const single = [];
	for (const x of parts) {
		const m = await modeAt(x.date);
		const nonPayer = x.party.party_ipn === NON_PAYER_IPN;
		let key = null;
		if (nonPayer && m.nonpayers === "daily") key = { k: `np:${x.date}`, source_type: "daily_np", source_id: Number(x.date.replace(/-/g, "")), source_part: "np", date: x.date };
		else if (!nonPayer && m.payers === "monthly" && x.party.id_client)
			key = { k: `m:${x.party.id_client}:${x.date.slice(0, 7)}`, source_type: "monthly", source_id: Number(x.party.id_client), source_part: x.date.slice(0, 7), date: monthEnd(x.date) };
		if (!key) {
			single.push(x);
			continue;
		}
		if (!groups.has(key.k)) groups.set(key.k, { ...key, items: [] });
		groups.get(key.k).items.push(x);
	}
	const orderDoc = new Map(); // замовлення → ПН (для РК)
	const alive = []; // ПН / РК замовлень, що утворюються за поточними даними
	for (const x of single) {
		const r = await upsertOut(idOrg, { kind: "pn", date: x.date, ...x.party, source_type: "order", source_id: x.idOrder, source_part: x.part, first_event: x.first_event, sums: x.sums, lines: x.lines, note: x.note });
		count(r);
		orderDoc.set(x.idOrder, r.id);
		alive.push(r.id);
	}
	const summary = [];
	for (const g of groups.values()) {
		const first = g.items[0];
		// Зведена за день на неплатників — тип причини 11 "складена за щоденними підсумками операцій"
		const party = g.source_type === "daily_np" ? { party_name: "Неплатник", party_ipn: NON_PAYER_IPN, party_code: "", id_client: null, reason_type: "11", not_issued: 1 } : first.party;
		const orders = [...new Set(g.items.map((x) => x.idOrder))];
		const r = await upsertOut(idOrg, {
			kind: "pn",
			date: g.date,
			...party,
			source_type: g.source_type,
			source_id: g.source_id,
			source_part: g.source_part,
			// Зведена за місяць одному покупцю — ритмічні постачання (код 4)
			summary_code: g.source_type === "monthly" ? 4 : null,
			first_event: [...new Set(g.items.map((x) => x.first_event))].length === 1 ? first.first_event : "mixed",
			sums: addSums(g.items.map((x) => x.sums)),
			lines: mergeLines(g.items.flatMap((x) => x.lines)),
			source_orders: orders,
			note: [...new Set(g.items.map((x) => x.ref))].join(", ").slice(0, 500),
		});
		count(r);
		summary.push(r.id);
		for (const id of orders) orderDoc.set(id, r.id);
		// Окремі чернетки цих частин замовлень більше не потрібні (тепер вони у зведеній ПН)
		for (const x of g.items) stat.removed += await dropDrafts(idOrg, "source_type = 'order' AND source_id = ? AND source_part = ?", [x.idOrder, x.part]);
	}
	// Зведені чернетки періоду, які більше не утворюються (змінився порядок складання), видаляються
	stat.removed += await dropDrafts(idOrg, `source_type IN ('daily_np', 'monthly') AND is_edited = 0 AND date BETWEEN ? AND ?${summary.length ? " AND id NOT IN (?)" : ""}`, summary.length ? [from, to, summary] : [from, to]);

	// ПН на перевищення ціни придбання над ціною постачання — окремо від зведених, на дату відвантаження
	const own = excessParts.length ? await ownParty(idOrg) : null;
	for (const x of excessParts) {
		const r = await upsertOut(idOrg, { kind: "pn", date: x.date, party_name: own.name, party_ipn: own.ipn, party_code: "", id_client: null, reason_type: "15", not_issued: 1, source_type: "order", source_id: x.idOrder, source_part: "min", first_event: "shipment", sums: x.sums, lines: x.lines, note: x.ref });
		count(r);
		alive.push(r.id);
	}
	if (excessNone.length) stat.removed += await dropDrafts(idOrg, "source_type = 'order' AND source_part = 'min' AND source_id IN (?)", [excessNone]);
	// 3. Повернення → РК (від'ємні суми) до ПН, яка охоплює замовлення (окрема або зведена)
	for (const x of refunds) {
		let parent = orderDoc.get(x.idOrder) || null;
		if (!parent) {
			const [[p]] = await pool.query(
				`SELECT id FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND kind = 'pn' AND status <> 'cancelled'
				    AND ((source_type = 'order' AND source_id = ?) OR JSON_CONTAINS(source_orders, CAST(? AS JSON)))
				  ORDER BY date DESC, id DESC LIMIT 1`,
				[idOrg, x.idOrder, String(x.idOrder)]
			);
			parent = p ? p.id : null;
		}
		const sm = sums(x.rows, 1);
		const r = await upsertOut(idOrg, { kind: "rk", date: x.rows.map((r) => r.d).sort()[0], ...x.party, id_parent: parent, source_type: "order_refund", source_id: x.rid, source_part: "ref", first_event: "", sums: sm, lines: refundLines(x.ref, sm), note: x.ref });
		count(r);
		alive.push(r.id);
	}
	// Чернетки періоду за видаленими замовленнями, скасованими продажами і поверненнями
	stat.removed += await dropDrafts(idOrg, `source_type IN ('order', 'order_refund') AND is_edited = 0 AND date BETWEEN ? AND ?${alive.length ? " AND id NOT IN (?)" : ""}`, alive.length ? [from, to, alive] : [from, to]);
	// Касовий метод: кредит вхідних ПН залежить від оплат постачальникам — перепровести вхідні ПН періоду
	if ([...modeCache.values()].some((m) => m.cash)) await require("./vatin").repostPeriod(idOrg, from, to);
	return stat;
}

/**
 * Рядки ПН з позицій замовлення і рядків регістру (ставка, база, ПДВ — з регістру; назва, кількість — з позицій).
 * Коди з картки товару: товар — УКТ ЗЕД (products.hs_code), послуга / робота — ДКПП (products.product_code);
 * одиниця — базова одиниця товару з кодом КСПОВО (Каталог → Одиниці виміру, код країни UA). Доставка — одиниця "послуга".
 */
const SERVICE_TYPES = ["service", "work"];
async function itemLines(idOrder, sale) {
	const P = require("./db").P;
	const [items] = await pool
		.query(`SELECT i.id, i.name, i.quantity, i.id_product, p.hs_code, p.product_code, p.accounting_type FROM \`${P}orders_items\` i LEFT JOIN \`${P}products\` p ON p.id = i.id_product WHERE i.id_order = ?`, [idOrder])
		.catch(() => [[]]);
	const units = require("../../../controllers/catalog/products/units");
	const idLang = await ukLang();
	const unitOf = await units.nationalFor(items.map((i) => i.id_product), "UA", idLang).catch(() => new Map());
	const service = await units.byCode("service", "UA", idLang).catch(() => null);
	const byKey = new Map();
	for (const r of sale) {
		const k = r.line_key;
		const e = byKey.get(k) || { rate: r.rate, base: D(0), vat: D(0) };
		e.base = e.base.plus(r.base);
		e.vat = e.vat.plus(r.amount);
		byKey.set(k, e);
	}
	const out = [];
	for (const [k, e] of byKey) {
		const it = items.find((i) => `i${i.id}` === k);
		const qty = it ? D(it.quantity) : D(1);
		const isService = k === "shipping" || (it && SERVICE_TYPES.includes(it.accounting_type));
		const u = it && it.id_product ? unitOf.get(Number(it.id_product)) : k === "shipping" ? service : null;
		out.push({
			name: it ? String(it.name || "").slice(0, 500) : k === "shipping" ? "Доставка" : k,
			kind: isService ? "service" : "goods",
			uktzed: !isService && it && it.hs_code ? String(it.hs_code).replace(/\D/g, "").slice(0, 10) : "",
			dkpp: isService && it && it.product_code ? String(it.product_code).trim().slice(0, 15) : "",
			unit: u ? String(u.national_name || u.symbol || "").slice(0, 32) : "",
			unit_code: u ? String(u.national_code || "").replace(/\D/g, "").slice(0, 4) : "",
			qty: qty.toString(),
			price: qty.sign() > 0 ? e.base.div(qty, 6).round(6).toString() : e.base.round(2).toString(),
			rate: e.rate,
			base: r2(e.base),
			vat: r2(e.vat),
		});
	}
	return out;
}
/**
 * Перевищення ціни придбання над ціною постачання (п. 188.1 ПКУ) за товарами замовлення з оподатковуваною ставкою.
 * Ціна придбання — собівартість продажу з оцінки запасів (inventory_valuation, рух "sale" замовлення) за товаром;
 * база постачання — з регістру ПДВ за рядками товару. Повертає { sums, lines } або null (немає перевищення чи оцінки).
 */
const TAXABLE = { STD: 20, R14: 14, R7: 7 };
async function minBaseExcess(idOrder, sale) {
	const P = require("./db").P;
	const [items] = await pool
		.query(`SELECT i.id, i.name, i.quantity, i.id_product, p.hs_code FROM \`${P}orders_items\` i LEFT JOIN \`${P}products\` p ON p.id = i.id_product WHERE i.id_order = ?`, [idOrder])
		.catch(() => [[]]);
	const [costs] = await pool
		.query(`SELECT id_product, -SUM(amount) AS cost FROM \`${P}inventory_valuation\` WHERE ref_type = 'order' AND ref_id = ? AND type = 'sale' GROUP BY id_product`, [idOrder])
		.catch(() => [[]]);
	if (!costs.length) return null;
	const costOf = new Map(costs.map((c) => [Number(c.id_product), D(c.cost)]));
	const byProduct = new Map();
	for (const r of sale) {
		if (!TAXABLE[r.rate]) continue;
		const it = items.find((i) => `i${i.id}` === r.line_key);
		if (!it || !it.id_product || !costOf.has(Number(it.id_product))) continue;
		const k = Number(it.id_product);
		const e = byProduct.get(k) || { name: it.name, hs: it.hs_code, rate: r.rate, base: D(0), qty: D(0), keys: new Set() };
		e.base = e.base.plus(r.base);
		if (!e.keys.has(r.line_key)) (e.keys.add(r.line_key), (e.qty = e.qty.plus(it.quantity || 0)));
		byProduct.set(k, e);
	}
	const rows = [];
	for (const [idProduct, e] of byProduct) {
		const diff = costOf.get(idProduct).minus(e.base).round(2);
		if (diff.lte("0.00")) continue;
		rows.push({ idProduct, rate: e.rate, base: diff, amount: diff.times(TAXABLE[e.rate]).div(100).round(2), name: e.name, hs: e.hs, qty: e.qty });
	}
	if (!rows.length) return null;
	const units = require("../../../controllers/catalog/products/units");
	const unitOf = await units.nationalFor(rows.map((r) => r.idProduct), "UA", await ukLang()).catch(() => new Map());
	return {
		sums: sums(rows.map((r) => ({ rate: r.rate, base: r.base.toString(), amount: r.amount.toString() })), 1),
		lines: rows.map((r) => ({
			name: `${String(r.name || "").slice(0, 440)} (перевищення ціни придбання)`,
			kind: "goods",
			uktzed: r.hs ? String(r.hs).replace(/\D/g, "").slice(0, 10) : "",
			dkpp: "",
			unit: unitOf.get(r.idProduct) ? String(unitOf.get(r.idProduct).national_name || unitOf.get(r.idProduct).symbol || "").slice(0, 32) : "",
			unit_code: unitOf.get(r.idProduct) ? String(unitOf.get(r.idProduct).national_code || "").replace(/\D/g, "").slice(0, 4) : "",
			qty: r.qty.sign() > 0 ? r.qty.toString() : "1",
			price: r.qty.sign() > 0 ? r.base.div(r.qty, 6).round(6).toString() : r.base.toString(),
			rate: r.rate,
			base: r2(r.base),
			vat: r2(r.amount),
		})),
	};
}
/** Мова контенту "uk" (назви одиниць для ПН), інакше основна */
let ukLangId = null;
async function ukLang() {
	if (ukLangId) return ukLangId;
	const langs = await require("../../../controllers/catalog/products/languages").active();
	const hit = langs.find((l) => String(l.iso).slice(0, 2) === "uk") || langs[0];
	ukLangId = hit ? hit.id : 1;
	return ukLangId;
}
const advanceLine = (ref, s) => ({ name: `Попередня оплата за замовленням ${ref}`, kind: "service", uktzed: "", dkpp: "", unit: "послуга", unit_code: "2454", qty: "1", price: s.base_20, rate: "STD", base: s.base_20, vat: s.vat_20 });
/** Рядки РК на повернення: окремо за кожною ставкою; зменшення — кількість −1, ціна додатна */
const refundLines = (ref, s) =>
	[
		["STD", "base_20", "vat_20"],
		["R14", "base_14", "vat_14"],
		["R7", "base_7", "vat_7"],
		["ZERO", "base_0", null],
		["EXEMPT", "base_exempt", null],
	]
		.filter(([, b]) => !D(s[b]).isZero())
		.map(([rate, b, v]) => ({ name: `Повернення за замовленням ${ref}`, kind: "adjustment", uktzed: "", dkpp: "", unit: "шт", unit_code: "2009", qty: D(s[b]).sign() < 0 ? "-1" : "1", price: D(s[b]).abs().toString(), rate, base: s[b], vat: v ? s[v] : "0" }));

/* ═══ Реєстр ═══ */
function shape(r) {
	return {
		id: Number(r.id),
		kind: r.kind,
		direction: r.direction,
		number: r.number,
		date: ymd(r.date),
		id_parent: r.id_parent ? Number(r.id_parent) : null,
		reason_type: r.reason_type,
		summary_code: r.summary_code ? Number(r.summary_code) : null,
		usage_kind: r.usage_kind || "taxable",
		is_fixed: !!r.is_fixed,
		is_edited: !!Number(r.is_edited) && r.source_type !== "manual",
		not_issued: !!r.not_issued,
		party_name: r.party_name,
		party_ipn: r.party_ipn,
		party_code: r.party_code,
		id_client: r.id_client ? Number(r.id_client) : null,
		id_supplier: r.id_supplier ? Number(r.id_supplier) : null,
		id_stock_doc: r.id_stock_doc ? Number(r.id_stock_doc) : null,
		matched_by: r.matched_by || null,
		buyer_registers: !!r.buyer_registers,
		sent_date: ymd(r.sent_date),
		buyer_deadline: r.buyer_registers && r.sent_date ? require("./db").addDays(ymd(r.sent_date), buyerDays(ymd(r.date))) : null,
		source_type: r.source_type,
		source_id: Number(r.source_id),
		source_part: r.source_part,
		first_event: r.first_event,
		base_20: String(r.base_20),
		vat_20: String(r.vat_20),
		base_14: String(r.base_14),
		vat_14: String(r.vat_14),
		base_7: String(r.base_7),
		vat_7: String(r.vat_7),
		base_0: String(r.base_0),
		base_exempt: String(r.base_exempt),
		total: String(r.total),
		vat: String(r.vat),
		lines: typeof r.lines === "string" ? JSON.parse(r.lines || "[]") : r.lines || [],
		status: r.status,
		reg_number: r.reg_number || "",
		reg_date: ymd(r.reg_date),
		deadline: ymd(r.deadline),
		note: r.note || "",
	};
}
async function list(idOrg, f = {}) {
	await ensure();
	const where = ["id_organization = ?"];
	const p = [Number(idOrg)];
	if (["out", "in"].includes(f.direction)) (where.push("direction = ?"), p.push(f.direction));
	if (["pn", "rk"].includes(f.kind)) (where.push("kind = ?"), p.push(f.kind));
	if (STATUSES.includes(f.status)) (where.push("status = ?"), p.push(f.status));
	if (isDate(f.from)) (where.push("date >= ?"), p.push(f.from));
	if (isDate(f.to)) (where.push("date <= ?"), p.push(f.to));
	const q = String(f.q || "").trim().slice(0, 64);
	if (q) (where.push("(number = ? OR party_name LIKE ? OR party_ipn = ? OR reg_number = ?)"), p.push(q, `%${q}%`, q, q));
	const [rows] = await pool.query(`SELECT * FROM ${T.vi} WHERE ${where.join(" AND ")} ORDER BY date DESC, id DESC LIMIT 1000`, p);
	const up = await require("./uploads").lastOf("id_invoice", rows.filter((r) => r.direction === "out").map((r) => Number(r.id)));
	return { rows: rows.map((r) => ({ ...shape(r), uploaded: up.get(Number(r.id)) || null })) };
}
async function get(idOrg, id) {
	await ensure();
	const [[r]] = await pool.query(`SELECT * FROM ${T.vi} WHERE id = ? AND id_organization = ?`, [Number(id), Number(idOrg)]);
	if (!r) throw httpErr(404, "modules.accountingUA.e.not_found");
	return shape(r);
}
/** Змінити чернетку: дата, номер, покупець, тип причини, рядки (суми перераховуються з рядків) */
async function save(idOrg, id, b) {
	const cur = await get(idOrg, id);
	if (cur.direction !== "out" || !EDITABLE.includes(cur.status)) throw httpErr(409, "modules.accountingUA.e.locked");
	if (!isDate(b.date)) throw httpErr(400, "modules.accountingUA.e.date");
	const number = String(b.number || "").trim().slice(0, 32);
	if (!/^\d{1,7}(\/\d{1,4})?$/.test(number)) throw httpErr(400, "modules.accountingUA.e.number");
	const [[dup]] = await pool.query(`SELECT id FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND kind = ? AND number = ? AND YEAR(date) = ? AND id <> ?`, [
		Number(idOrg),
		cur.kind,
		number,
		Number(b.date.slice(0, 4)),
		cur.id,
	]);
	if (dup) throw httpErr(409, "modules.accountingUA.e.number_dup");
	let ipn = String(b.party_ipn || "").replace(/\D/g, "");
	const nonPayer = ipn === NON_PAYER_IPN || !ipn;
	if (nonPayer) ipn = NON_PAYER_IPN;
	else if (!ipnOk(ipn)) throw httpErr(400, "modules.accountingUA.e.vat_ipn");
	const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 500).map((l) => ({
		name: String(l.name || "").trim().slice(0, 500),
		kind: ["goods", "service", "adjustment", "comp"].includes(l.kind) ? l.kind : "goods",
		uktzed: String(l.uktzed || "").replace(/\D/g, "").slice(0, 10),
		dkpp: String(l.dkpp || "").trim().slice(0, 15),
		unit: String(l.unit || "").slice(0, 32),
		unit_code: String(l.unit_code || "").replace(/\D/g, "").slice(0, 4),
		qty: D(String(l.qty || "1").replace(",", ".")).toString(),
		price: D(String(l.price || "0").replace(",", ".")).toString(),
		rate: Object.keys(RATE_COL).includes(l.rate) ? l.rate : "STD",
	}));
	if (!lines.length || lines.some((l) => !l.name)) throw httpErr(400, "modules.accountingUA.e.lines");
	const PCT = { STD: 20, R14: 14, R7: 7 };
	const calc = lines.map((l) => {
		const base = D(l.qty).times(l.price).round(2);
		const vat = PCT[l.rate] ? base.times(PCT[l.rate]).div(100).round(2) : D(0);
		return { ...l, base: base.toString(), vat: vat.toString() };
	});
	const s = sums(calc.map((l) => ({ rate: l.rate, base: l.base, amount: l.vat })), 1);
	await pool.query(`UPDATE ${T.vi} SET ?, date_edit = NOW() WHERE id = ?`, [
		{
			date: b.date,
			number,
			party_name: String(b.party_name || "").trim().slice(0, 255),
			party_ipn: ipn,
			party_code: String(b.party_code || "").replace(/\D/g, "").slice(0, 10),
			reason_type: nonPayer ? (["02", "11"].includes(b.reason_type) ? b.reason_type : "02") : String(b.reason_type || "").replace(/\D/g, "").slice(0, 2),
			not_issued: nonPayer || b.not_issued || [COMP_IPN, "500000000000"].includes(ipn) || cur.reason_type === "15" ? 1 : 0,
			...s,
			lines: JSON.stringify(calc),
			buyer_registers: cur.direction === "out" ? buyerRegisters(cur.kind, s.vat, ipn) : 0,
			deadline: deadline(b.date),
			is_edited: 1,
			note: String(b.note || "").trim().slice(0, 500) || null,
		},
		cur.id,
	]);
	await touched(cur);
	return { id: cur.id };
}
/** Документи з власними проведеннями: вхідні ПН / РК і ПН / РК на п. 198.5 / 199.1 — у чергу після кожної зміни */
async function touched(x) {
	const posting = require("../../../controllers/accounting/posting");
	if (x.direction === "in") await posting.enqueue(null, "ua_vat_in", x.id);
	else if (["comp", "comp_rk"].includes(x.source_type)) await posting.enqueue(null, "ua_vat_comp", x.id);
	else await posting.enqueue(null, "ua_vat_out", x.id);
}
/**
 * Скласти ПН вручну: продаж поза замовленнями (ОЗ, послуги) або послуги нерезидента (умовний ІПН, покупець — сама організація).
 * Створюється порожня чернетка — реквізити й рядки заповнюються в картці.
 */
async function create(idOrg, b) {
	await ensure();
	const date = isDate(b.date) ? b.date : today();
	const nonres = b.type === "nonresident";
	const [[m]] = await pool.query(`SELECT MAX(source_id) AS n FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND source_type = 'manual'`, [Number(idOrg)]);
	const r = await upsertOut(Number(idOrg), {
		kind: "pn",
		date,
		party_name: nonres ? (await ownParty(idOrg)).name : "",
		party_ipn: nonres ? "500000000000" : NON_PAYER_IPN,
		reason_type: nonres ? "14" : "02",
		not_issued: 1,
		source_type: "manual",
		source_id: (Number(m && m.n) || 0) + 1,
		source_part: "",
		sums: sums([], 1),
		lines: [],
	});
	return { id: r.id };
}
/** Послуги нерезидента: зареєстровані ПН, податковий кредит за якими — у періоді */
async function nonresCredit(idOrg, from, to) {
	await ensure();
	const [rows] = await pool.query(`SELECT * FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND kind = 'pn' AND party_ipn = '500000000000' AND status = 'registered' AND date <= ?`, [Number(idOrg), to]);
	return rows.map(shape).filter((x) => {
		const d = creditDate(x);
		return d >= from && d <= to;
	});
}
/** Зміна статусу: ready / sent / registered (з номером) / blocked / rejected / cancelled / draft */
async function setStatus(idOrg, id, b) {
	const cur = await get(idOrg, id);
	const st = String(b.status || "");
	if (!STATUSES.includes(st)) throw httpErr(400, "modules.accountingUA.e.status");
	if (st === "draft" && !["ready", "rejected"].includes(cur.status)) throw httpErr(409, "modules.accountingUA.e.locked");
	const row = { status: st };
	if (st === "registered") {
		row.reg_number = String(b.reg_number || cur.reg_number || "").trim().slice(0, 32) || null;
		row.reg_date = isDate(b.reg_date) ? b.reg_date : today();
	}
	if (st === "sent") row.sent_date = isDate(b.sent_date) ? b.sent_date : cur.sent_date || today();
	if (st === "ready") {
		const p = problemsOf(cur);
		if (p.length) throw httpErr(400, "modules.accountingUA.e.not_ready", { problems: p.join(", ") });
	}
	await pool.query(`UPDATE ${T.vi} SET ?, date_edit = NOW() WHERE id = ?`, [row, cur.id]);
	// Зупинення реєстрації — відкривається справа (пояснення, рішення комісії, оскарження)
	if (st === "blocked" && cur.direction === "out") await require("./vatblock").open(idOrg, cur.id, isDate(b.date_blocked) ? b.date_blocked : today(), null);
	await touched(cur);
	return { id: cur.id, status: st };
}
async function remove(idOrg, id) {
	const cur = await get(idOrg, id);
	if (cur.direction === "out" && cur.status !== "draft") throw httpErr(409, "modules.accountingUA.e.locked");
	await pool.query(`DELETE FROM ${T.vi} WHERE id = ?`, [cur.id]);
	await touched(cur);
	return {};
}
/** Що заважає підготувати ПН: коди проблем */
function problemsOf(x) {
	const p = [];
	if (!x.lines.length) p.push("lines");
	if (!ipnOk(x.party_ipn)) p.push("vat_ipn");
	if (x.kind === "rk" && !x.id_parent) p.push("parent");
	if (D(x.total).isZero()) p.push("zero");
	// Рядки: товар — код УКТ ЗЕД, послуга — код ДКПП (ст. 201.1 ПКУ), одиниця з кодом КСПОВО
	const ls = (x.lines || []).filter((l) => !["adjustment", "comp"].includes(l.kind));
	if (ls.some((l) => l.kind !== "service" && !l.uktzed)) p.push("uktzed");
	if (ls.some((l) => l.kind === "service" && !l.dkpp)) p.push("dkpp");
	if (ls.some((l) => !l.unit || !l.unit_code)) p.push("unit");
	return p;
}

/* ═══ Перевірки, контроль, строки ═══ */
async function checks(idOrg, from, to) {
	await ensure();
	if (!isDate(from) || !isDate(to) || from > to) throw httpErr(400, "modules.accountingUA.e.date");
	const now = today();
	const [rows] = await pool.query(`SELECT * FROM ${T.vi} WHERE id_organization = ? AND date BETWEEN ? AND ?`, [Number(idOrg), from, to]);
	const list = rows.map(shape);
	const out = [];
	for (const x of list) {
		if (x.status === "cancelled") continue;
		// РК, що реєструє покупець: продавець надсилає РК, покупець реєструє у свій строк; зменшення — лише після реєстрації
		if (x.direction === "out" && x.buyer_registers) {
			if (EDITABLE.includes(x.status)) out.push({ level: "info", code: "rk_buyer_send", id: x.id, number: x.number, date: x.date, name: x.party_name });
			else if (x.status === "sent" && x.buyer_deadline && x.buyer_deadline < now) out.push({ level: "warning", code: "rk_buyer_overdue", id: x.id, number: x.number, date: x.date, deadline: x.buyer_deadline, name: x.party_name });
			else if (x.status === "rejected") out.push({ level: "warning", code: "rk_buyer_rejected", id: x.id, number: x.number, date: x.date, name: x.party_name });
			continue;
		}
		const open = x.direction === "out" && ["draft", "ready", "sent", "rejected"].includes(x.status);
		if (open && x.deadline && x.deadline < now) out.push({ level: "danger", code: "overdue", id: x.id, number: x.number, date: x.date, deadline: x.deadline });
		else if (open && x.deadline && x.deadline <= require("./db").addDays(now, 3)) out.push({ level: "warning", code: "deadline_soon", id: x.id, number: x.number, date: x.date, deadline: x.deadline });
		if (x.status === "rejected") out.push({ level: "warning", code: "rejected", id: x.id, number: x.number, date: x.date });
		if (x.direction === "out" && EDITABLE.includes(x.status)) for (const c of problemsOf(x)) out.push({ level: "warning", code: "problem_" + c, id: x.id, number: x.number, date: x.date });
		if (x.note === "check_rate" && x.status === "draft") out.push({ level: "info", code: "check_rate", id: x.id, number: x.number, date: x.date });
	}
	// Покупець на дату ПН: статус платника ПДВ з картки контрагента не збігається з ПН; діючі ризикові ознаки покупця
	const clientAcc = require("../../../controllers/clients/accounting");
	const open = list.filter((x) => x.direction === "out" && EDITABLE.includes(x.status) && x.id_client);
	for (const x of open.slice(0, 500)) {
		const st = await clientAcc.statusAt(x.id_client, x.date).catch(() => null);
		if (!st) continue;
		const payer = x.party_ipn !== NON_PAYER_IPN;
		if (st.vat_payer !== payer || (payer && st.vat_number && st.vat_number !== x.party_ipn))
			out.push({ level: "warning", code: "buyer_status", id: x.id, number: x.number, date: x.date });
	}
	const flagged = await clientAcc.activeFlags(open.map((x) => x.id_client), ["warning", "danger"]).catch(() => []);
	for (const x of open) {
		const f = flagged.find((r) => r.id === Number(x.id_client));
		if (f) out.push({ level: "info", code: "buyer_flag", id: x.id, number: x.number, date: x.date, name: f.name });
	}
	// Постачання пов'язаній особі (організація групи): база — не нижче звичайної ціни (п. 188.1, ст. 39 ПКУ),
	// перевищення звичайної ціни над ціною постачання — окремою ПН з типом причини 15 (вручну)
	const [group] = await pool.query(`SELECT id_client FROM ${T.org} WHERE id_client IS NOT NULL AND id <> ?`, [Number(idOrg)]).catch(() => [[]]);
	const related = new Set(group.map((g) => Number(g.id_client)));
	for (const x of list) if (x.direction === "out" && x.kind === "pn" && x.status !== "cancelled" && x.id_client && related.has(x.id_client)) out.push({ level: "info", code: "related_party", id: x.id, number: x.number, date: x.date, name: x.party_name });
	// СЕА ПДВ: ліміту не вистачає на ПН / РК, що чекають реєстрації
	out.push(...(await require("./vatsea").checksSea(idOrg)));
	// Зупинені ПН / РК: пояснення, рішення комісії, оскарження
	out.push(...(await require("./vatblock").checksBlocks(idOrg, from, to)));
	// Вхідні: надходження без ПН постачальника, ПН без надходження
	out.push(...(await require("./vatin").checksIn(idOrg, from, to)));
	// П. 198.5, ст. 199: зведені ПН місяця, річний перерахунок
	out.push(...(await require("./vat199").checks199(idOrg, from, to)));
	// Продажі без ПН і рахунок 6412 проти накладних
	out.push(...(await require("./vatout").checksOut(idOrg, from, to)));
	return { rows: out };
}
/** Контроль ПДВ за місяць: зобов'язання (вихідні), кредит (вхідні зареєстровані), до сплати; частка ст. 199 */
async function control(idOrg, month) {
	await ensure();
	if (!/^\d{4}-\d{2}$/.test(String(month))) throw httpErr(400, "modules.accountingUA.e.date");
	const from = `${month}-01`;
	const to = monthEnd(from);
	// Зобов'язання і кредит — за датою впливу на період, як у декларації (outRows, vatin.creditRows)
	const rows = await outRows(idOrg, from, to);
	const output = rows.reduce((a, r) => a.plus(r.vat), D(0));
	const outputReg = rows.filter((r) => r.status === "registered").reduce((a, r) => a.plus(r.vat), D(0));
	const input = (await require("./vatin").creditRows(idOrg, from, to)).reduce((a, r) => a.plus(r.amounts.vat), (await nonresCredit(idOrg, from, to)).reduce((a, r) => a.plus(r.vat), D(0)));
	const [[reg]] = await pool.query(
		`SELECT SUM(CASE WHEN r.direction = 'output' THEN r.amount_base END) AS out_vat, SUM(CASE WHEN r.direction = 'input' THEN r.amount_base END) AS in_vat
		   FROM ${T.rg} r JOIN ${T.tx} t ON t.id = r.id_tax AND t.code = 'VAT' WHERE r.id_organization = ? AND r.date_event BETWEEN ? AND ?`,
		[Number(idOrg), from, to]
	);
	// Ст. 199 ПКУ: частка, що застосовується в місяці
	const share = await require("./vat199").shareFor(idOrg, month);
	return {
		month,
		output: r2(output),
		output_registered: r2(outputReg),
		input: r2(input),
		payable: r2(output.minus(input)),
		register_output: r2(reg && reg.out_vat),
		register_input: r2(reg && reg.in_vat),
		art199_year: share.period,
		art199_coef: share.basis === "none" ? null : share.share,
		declaration_due: require("./fop").workday(monthDay(from, 1, 20)),
		payment_due: require("./fop").workday(monthDay(from, 1, 30)),
	};
}
/** Відкриті ПН / РК за граничними строками (для календаря) */
async function deadlines(idOrg, year) {
	await ensure();
	const [rows] = await pool.query(
		`SELECT DATE_FORMAT(deadline, '%Y-%m-%d') AS deadline, DATE_FORMAT(date, '%Y-%m') AS period, COUNT(*) AS n FROM ${T.vi}
		  WHERE id_organization = ? AND direction = 'out' AND status IN ('draft', 'ready', 'sent', 'rejected') AND YEAR(deadline) = ? GROUP BY deadline, period`,
		[Number(idOrg), Number(year)]
	);
	return rows.map((r) => ({ deadline: r.deadline, period: r.period, count: Number(r.n) }));
}

/* ═══ Таблиця даних платника ═══ */
async function tdp(idOrg) {
	await ensure();
	const [rows] = await pool.query(`SELECT * FROM ${T.tdp} WHERE id_organization = ? ORDER BY kind, code`, [Number(idOrg)]);
	return { rows: rows.map((r) => ({ id: Number(r.id), kind: r.kind, code: r.code, description: r.description || "", status: r.status, date_status: ymd(r.date_status) })) };
}
async function saveTdp(idOrg, b) {
	await ensure();
	const kind = String(b.kind || "");
	if (!["kved", "uktzed", "dkpp"].includes(kind)) throw httpErr(400, "modules.accountingUA.e.type");
	const code = String(b.code || "").trim().replace(/\s/g, "").slice(0, 16);
	if (!code) throw httpErr(400, "modules.accountingUA.e.code");
	const status = ["draft", "submitted", "accepted", "rejected"].includes(b.status) ? b.status : "draft";
	const row = { id_organization: Number(idOrg), kind, code, description: String(b.description || "").trim().slice(0, 500) || null, status, date_status: isDate(b.date_status) ? b.date_status : null };
	if (Number(b.id)) await pool.query(`UPDATE ${T.tdp} SET ? WHERE id = ? AND id_organization = ?`, [row, Number(b.id), Number(idOrg)]);
	else await pool.query(`INSERT INTO ${T.tdp} SET ?, date_add = NOW() ON DUPLICATE KEY UPDATE description = VALUES(description), status = VALUES(status), date_status = VALUES(date_status)`, [row]);
	return {};
}
async function removeTdp(idOrg, id) {
	await ensure();
	await pool.query(`DELETE FROM ${T.tdp} WHERE id = ? AND id_organization = ?`, [Number(id), Number(idOrg)]);
	return {};
}

module.exports = {
	_build: { addSums, mergeLines, monthEnd, buyerRegisters, minBaseExcess, scaleLines, refundLines, outDate }, STATUSES, NON_PAYER_IPN, COMP_IPN, SPECIAL_IPNS, deadline, creditDate, create, nonresCredit, touched, outRows, ownParty, build, list, get, save, setStatus, remove, problemsOf, checks, control, deadlines, tdp, saveTdp, removeTdp, upsertOut, sums, shape };
