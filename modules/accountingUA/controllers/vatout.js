"use strict";

/**
 * Податкові зобов'язання в книзі та звірка регістру, накладних, книги і декларації (пункт 52).
 *
 *  Проведення (провайдер "ua_vat_out", документ vat_out): кожна видана ПН / РК, крім зведених за п. 198.5 / 199.1 (vat199.js),
 *  на дату, з якої вона впливає на декларацію (vat.outDate): ПН — дата першої події, РК на зменшення — лише після реєстрації.
 *    doc.flow = "sale"               — Дт 643 Кт 6412 (РК на зменшення навпаки). Продаж і повернення ставлять ПДВ на 643
 *                                      (Дт 70 Кт 643), тож сальдо 643 — різниця в часі: аванси, незареєстровані РК, продажі без ПН;
 *    doc.flow = "excess"             — перевищення ціни придбання (п. 188.1): Дт 949 Кт 6412;
 *    doc.flow = "nonresident"        — послуги нерезидента (ІПН 500000000000): Дт 644 Кт 6412;
 *    doc.flow = "nonresident_credit" — вони ж після реєстрації: Дт 6412 Кт 644.
 *  У податковий регістр пишуться лише документи, яких немає в регістрі замовлень: перевищення, нерезидент, складені вручну.
 *
 *  Звірка (reconcile): від ПДВ регістру за місяць до ПДВ накладних — за причинами, без нерозібраного залишку;
 *  поруч — рахунок 6412, сальдо 643 і збережена декларація проти поточного розрахунку.
 */
const money = require("../../../helpers/money");
const { pool, P, T, httpErr, pad, ymd, monthEnd, addDays, today, ensure } = require("./db");

const D = (v) => money.D(v || 0);
const r2 = (v) => D(v).round(2).toString();
const SOURCE = "ua_vat_out";
const COMP = ["comp", "comp_rk"];
const NONRES = "500000000000";
/** Копійки заокруглення рядків замовлення, які не вважаються розбіжністю */
const EPS = "0.05";

/** Вид документа: comp, excess, nonresident, manual (складена вручну), sale (з замовлень) */
function flowOf(x) {
	if (COMP.includes(x.source_type)) return "comp";
	if (x.source_type === "order" && x.source_part === "min") return "excess";
	if (x.party_ipn === NONRES) return "nonresident";
	// Перенесена з M.E.Doc накладна не має замовлення в системі — проводиться як складена вручну
	return ["manual", "import"].includes(x.source_type) ? "manual" : "sale";
}

/* ═══ Проведення ═══ */
async function enqueue(id) {
	await require("../../../controllers/accounting/posting").enqueue(null, SOURCE, Number(id));
}
async function load(id) {
	await ensure();
	const [[x]] = await pool.query(`SELECT * FROM ${T.vi} WHERE id = ? AND direction = 'out'`, [Number(id)]);
	if (!x || x.status === "cancelled" || D(x.vat).isZero()) return [];
	const flow = flowOf(x);
	if (flow === "comp") return [];
	const vat = require("./vat");
	const date = vat._build.outDate(x);
	if (!date) return [];
	const own = flow === "sale" ? null : await require("./vatin").calcOf(x);
	const base = {
		id_organization: Number(x.id_organization),
		date_doc: ymd(x.date),
		description: `${x.kind === "rk" ? "РК" : "ПН"} ${x.number} · ${x.party_name || x.party_ipn}`,
	};
	const vars = (f) => ({ doc: { id: Number(x.id), number: x.number, vat: D(x.vat).abs().round(2).toString(), sign: D(x.vat).sign() < 0 ? -1 : 1, flow: f } });
	const tax = (direction) => (own ? { direction, calc: own, party: null, currency: "UAH", k: "1", sign: 1 } : null);
	const out = [{ ...base, doc_type: "vat_out", ref: String(x.id), date, vars: vars(flow === "manual" ? "sale" : flow), tax: tax("output") }];
	if (flow === "nonresident" && x.status === "registered") out.push({ ...base, doc_type: "vat_out", ref: `${x.id}:credit`, date: vat.creditDate(x), vars: vars("nonresident_credit"), tax: tax("input") });
	return out;
}
async function listIds(from, to, idOrg) {
	const [rows] = await pool.query(
		`SELECT id FROM ${T.vi} WHERE direction = 'out' AND source_type NOT IN ('comp', 'comp_rk') AND date BETWEEN ? AND ?${idOrg ? " AND id_organization = ?" : ""}`,
		idOrg ? [from, to, idOrg] : [from, to]
	);
	return rows.map((r) => Number(r.id));
}
function registerProvider() {
	require("../../../controllers/accounting/posting").registerProvider(SOURCE, { docTypes: ["vat_out"], load, list: listIds });
}

/* ═══ Звірка ═══ */
/**
 * Групи замовлень, пов'язаних спільними (зведеними) ПН. reg: [{ order, date, vat }]; docs: [{ orders, date, effective, vat, kind }].
 * Повертає [{ orders: [id], reg: […], docs: […] }].
 */
function groupsOf(reg, docs) {
	const parent = new Map();
	const find = (x) => {
		if (!parent.has(x)) parent.set(x, x);
		let r = x;
		while (parent.get(r) !== r) r = parent.get(r);
		while (parent.get(x) !== r) {
			const n = parent.get(x);
			parent.set(x, r);
			x = n;
		}
		return r;
	};
	for (const r of reg) find(r.order);
	for (const d of docs) for (const o of d.orders) parent.set(find(o), find(d.orders[0]));
	const out = new Map();
	const at = (root) => {
		if (!out.has(root)) out.set(root, { orders: [], reg: [], docs: [] });
		return out.get(root);
	};
	for (const o of [...parent.keys()]) at(find(o)).orders.push(o);
	for (const r of reg) at(find(r.order)).reg.push(r);
	for (const d of docs) at(find(d.orders[0])).docs.push(d);
	return [...out.values()];
}

/**
 * Стан групи на дату: reg — ПДВ регістру, inv — ПДВ накладних, що вплинули на декларацію, pending — РК на зменшення без реєстрації
 * (від'ємна сума), rest = inv + pending − reg: більше нуля — ПН раніше за продаж (аванс), менше — продаж без ПН.
 */
function groupState(g, cut) {
	const sum = (list, get) => list.reduce((a, x) => a.plus(get(x)), D(0));
	const reg = sum(g.reg.filter((r) => r.date <= cut), (r) => r.vat);
	const inv = sum(g.docs.filter((d) => d.effective && d.effective <= cut), (d) => d.vat);
	const pending = sum(g.docs.filter((d) => d.date <= cut && (!d.effective || d.effective > cut)), (d) => d.vat);
	const rest = inv.plus(pending).minus(reg).round(4);
	const small = rest.abs().lte(EPS);
	return { reg, inv, pending, advance: !small && rest.sign() > 0 ? rest : D(0), missing: !small && rest.sign() < 0 ? rest.neg() : D(0), rounding: small ? rest : D(0) };
}

/**
 * Перехід від регістру до накладних за період (чиста функція):
 *   накладні = регістр + аванси − продажі без ПН − РК без реєстрації (зміна за період) + заокруглення.
 * Повертає { register, invoices, steps: { advance, missing, pending, rounding }, open: [{ orders, reason, amount }] }.
 */
function bridge(reg, docs, from, to) {
	const before = addDays(from, -1);
	const total = { register: D(0), invoices: D(0) };
	const steps = { advance: D(0), missing: D(0), pending: D(0), rounding: D(0) };
	const open = [];
	for (const g of groupsOf(reg, docs)) {
		const a = groupState(g, before);
		const b = groupState(g, to);
		total.register = total.register.plus(b.reg).minus(a.reg);
		total.invoices = total.invoices.plus(b.inv).minus(a.inv);
		steps.advance = steps.advance.plus(b.advance).minus(a.advance);
		steps.missing = steps.missing.minus(b.missing).plus(a.missing);
		steps.pending = steps.pending.minus(b.pending).plus(a.pending);
		steps.rounding = steps.rounding.plus(b.rounding).minus(a.rounding);
		for (const reason of ["missing", "advance", "pending"]) if (!b[reason].isZero()) open.push({ orders: g.orders, reason, amount: b[reason].abs().round(2).toString() });
	}
	return {
		register: r2(total.register),
		invoices: r2(total.invoices),
		steps: Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, r2(v)])),
		open: open.sort((x, y) => Number(y.amount) - Number(x.amount)),
	};
}

/** Рядки регістру замовлень і видані ПН / РК до дати: { start, reg, docs, other } */
async function dataTo(idOrg, to) {
	const { _build } = require("./vat");
	const [rows] = await pool.query(
		`SELECT id, kind, date, status, reg_date, sent_date, buyer_registers, vat, total, party_ipn, source_type, source_id, source_part, source_orders FROM ${T.vi}
		  WHERE id_organization = ? AND direction = 'out' AND status <> 'cancelled' AND date <= ? ORDER BY date, id`,
		[Number(idOrg), to]
	);
	// До першої ПН облік ПДВ у системі не вівся — старі продажі не є розбіжністю
	const start = rows.length ? `${ymd(rows[0].date).slice(0, 7)}-01` : null;
	const refundIds = rows.filter((r) => r.source_type === "order_refund").map((r) => Number(r.source_id));
	const [refunds] = refundIds.length ? await pool.query(`SELECT id, id_order FROM ${T.or} WHERE id IN (?)`, [refundIds]) : [[]];
	const orderOf = new Map(refunds.map((r) => [Number(r.id), Number(r.id_order)]));
	const docs = [];
	const other = [];
	for (const r of rows) {
		const x = { id: Number(r.id), kind: r.kind, date: ymd(r.date), effective: _build.outDate(r), vat: String(r.vat), flow: flowOf(r) };
		if (x.flow !== "sale") {
			other.push(x);
			continue;
		}
		const list = typeof r.source_orders === "string" ? JSON.parse(r.source_orders || "[]") : r.source_orders || [];
		x.orders = r.source_type === "order" ? [Number(r.source_id)] : r.source_type === "order_refund" ? [orderOf.get(Number(r.source_id)) || `r${r.source_id}`] : list.length ? list.map(Number) : [`d${r.id}`];
		docs.push(x);
	}
	const [reg] = start
		? await pool.query(
				`SELECT r.source_id, r.date_event, SUM(r.amount_base) AS vat FROM ${T.rg} r JOIN ${T.tx} t ON t.id = r.id_tax AND t.code = 'VAT'
				  WHERE r.id_organization = ? AND r.direction = 'output' AND r.source_type = 'order' AND r.date_event BETWEEN ? AND ? GROUP BY r.source_id, r.date_event`,
				[Number(idOrg), start, to]
			)
		: [[]];
	return { start, reg: reg.map((r) => ({ order: Number(r.source_id), date: ymd(r.date_event), vat: String(r.vat) })), docs, other };
}

/** ПДВ накладних поза замовленнями за період, за видами */
function otherSums(other, from, to) {
	const out = { excess: D(0), nonresident: D(0), manual: D(0), comp: D(0) };
	for (const x of other) if (x.effective && x.effective >= from && x.effective <= to) out[x.flow] = out[x.flow].plus(x.vat);
	return out;
}
/** Податковий кредит періоду: вхідні ПН / РК і послуги нерезидента після реєстрації */
async function creditOf(idOrg, from, to) {
	const rows = await require("./vatin").creditRows(idOrg, from, to);
	const own = await require("./vat").nonresCredit(idOrg, from, to);
	return rows.reduce((a, r) => a.plus(r.amounts.vat), D(0)).plus(own.reduce((a, r) => a.plus(r.vat), D(0)));
}

/** Рахунок 6412 за період за накладними: { net, orders, balance643 } або null (немає книги за планом 291) */
async function glOf(idOrg, from, to) {
	const profit = require("./profit");
	const l = await profit.uaLedger(idOrg);
	if (!l) return null;
	let net = D(0);
	for (const sourceType of [SOURCE, "ua_vat_comp", "ua_vat_in"]) {
		const t = await profit.turnover(l.id, l.id_chart, ["6412"], from, to, { sourceType });
		net = net.plus(t.ct).minus(t.dt);
	}
	// Проведення замовлень прямо на 6412 — за правилами до версії пакета 2026.12.8 (потрібне перепроведення)
	const old = await profit.turnover(l.id, l.id_chart, ["6412"], from, to, { sourceType: "order" });
	const b = await profit.turnover(l.id, l.id_chart, ["643"], "1970-01-01", to);
	return { net: r2(net), orders: r2(old.ct.minus(old.dt)), balance643: r2(b.ct.minus(b.dt)) };
}

/** Звірка місяця */
async function reconcile(org, month) {
	await ensure();
	if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) throw httpErr(400, "modules.accountingUA.e.date");
	const from = `${month}-01`;
	const to = monthEnd(from);
	const data = await dataTo(org.id, to);
	const b = bridge(data.reg, data.docs, from, to);
	const oth = otherSums(data.other, from, to);
	const output = D(b.invoices).plus(oth.excess).plus(oth.nonresident).plus(oth.manual).plus(oth.comp);
	const credit = await creditOf(org.id, from, to);
	const [[reg]] = await pool.query(
		`SELECT SUM(r.amount_base) AS v FROM ${T.rg} r JOIN ${T.tx} t ON t.id = r.id_tax AND t.code = 'VAT' WHERE r.id_organization = ? AND r.direction = 'input' AND r.date_event BETWEEN ? AND ?`,
		[Number(org.id), from, to]
	);
	const open = b.open.slice(0, 200);
	const ids = [...new Set(open.flatMap((o) => o.orders))].filter(Number.isInteger);
	const [refs] = ids.length ? await pool.query(`SELECT id, reference FROM ${T.o} WHERE id IN (?)`, [ids]) : [[]];
	const refOf = new Map(refs.map((r) => [Number(r.id), r.reference || `#${r.id}`]));
	return {
		month,
		start: data.start,
		register: b.register,
		steps: { ...b.steps, ...Object.fromEntries(Object.entries(oth).map(([k, v]) => [k, r2(v)])) },
		output: r2(output),
		credit: r2(credit),
		register_input: r2(reg && reg.v),
		payable: r2(output.minus(credit)),
		gl: await glOf(org.id, from, to),
		declaration: await require("./reports").vatState(org, month),
		open: open.map((o) => ({ reason: o.reason, amount: o.amount, orders: o.orders.filter(Number.isInteger).map((id) => ({ id, ref: refOf.get(id) || `#${id}` })) })),
		open_total: b.open.length,
	};
}

/** Перевірки: продажі без ПН на кінець періоду; рахунок 6412 проти накладних за період */
async function checksOut(idOrg, from, to) {
	await ensure();
	const now = today();
	const end = to < now ? to : now;
	if (end < from) return [];
	const out = [];
	const data = await dataTo(idOrg, end);
	const missing = bridge(data.reg, data.docs, from, end).open.filter((o) => o.reason === "missing");
	if (missing.length) out.push({ level: "warning", code: "register_diff", date: end, count: missing.length, diff: r2(missing.reduce((a, o) => a.plus(o.amount), D(0))) });
	const gl = await glOf(idOrg, from, end);
	if (gl) {
		const need = (await require("./vat").outRows(idOrg, from, end)).reduce((a, r) => a.plus(r.vat), D(0)).minus(await creditOf(idOrg, from, end));
		if (!D(gl.orders).isZero()) out.push({ level: "warning", code: "gl_old", amount: gl.orders });
		else if (need.minus(gl.net).abs().gt("1")) out.push({ level: "warning", code: "gl_diff", amount: gl.net, limit: r2(need), diff: r2(need.minus(gl.net)) });
	}
	return out;
}

/** Щодня: чернетки ПН / РК за минулий і поточний місяць для організацій — платників ПДВ (перша подія без участі людини) */
async function daily() {
	const fop = require("./fop");
	await ensure();
	const now = today();
	const [y, m] = now.split("-").map(Number);
	const from = m === 1 ? `${y - 1}-12-01` : `${y}-${pad(m - 1)}-01`;
	const [orgs] = await pool.query(`SELECT DISTINCT id_organization AS id FROM ${T.pr}`);
	for (const o of orgs) {
		const p = await fop.profileAt(o.id, now);
		if (!p || !fop.isVat(p.regime)) continue;
		// Період — не раніше початку поточного профілю: до нього організація могла не бути платником ПДВ
		const since = p.date_from > from ? p.date_from : from;
		await require("./vat").build(Number(o.id), since, now).catch((e) => require("../../../logging/logging").error("[accountingUA vat daily]", o.id, e));
	}
}

module.exports = { SOURCE, NONRES, flowOf, enqueue, load, registerProvider, reconcile, checksOut, daily, _test: { bridge, groupsOf } };
