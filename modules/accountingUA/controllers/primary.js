"use strict";

/**
 * Первинні документи України для друку, крім каси та авансових звітів (controllers/forms.js):
 *   основні засоби — введення (ОЗ-1), внутрішнє переміщення (ОЗ-1), модернізація (ОЗ-2), списання (ОЗ-3), картка (ОЗ-6),
 *                    переоцінка, зменшення корисності, консервація;
 *   бухгалтерська довідка — операція журналу проводок;
 *   запаси — акт списання, накладна-вимога на переміщення і видачу (М-11), інвентаризаційний опис;
 *   каса — акт інвентаризації наявних коштів;
 *   платіжна інструкція банку.
 *
 * Кожна функція повертає готовий до друку документ (views/primary.ejs):
 *   { title, form, number, date, approve, stamp, fields: [[підпис, значення]], text, tables: [{ title, head: [{ t, num }], rows, foot }], after: [[підпис, значення]], signs: [[роль, ім'я]] }
 */
const { pool, P, httpErr, isDate, ymd } = require("./db");
const { D } = require("../../../helpers/money");
const L = require("../data/primary-uk.json");

const T = {
	a: `\`${P}fa_assets\``, ev: `\`${P}fa_events\``, dep: `\`${P}fa_depreciation\``, u: `\`${P}users\``, d: `\`${P}company_departments\``, sup: `\`${P}products_suppliers\``,
	sd: `\`${P}products_stock_documents\``, si: `\`${P}products_stock_documents_items\``, wh: `\`${P}products_warehouses\``, pr: `\`${P}products\``, pd: `\`${P}products_description\``, val: `\`${P}inventory_valuation\``, mv: `\`${P}products_stock_movements\``,
	ma: `\`${P}money_accounts\``, po: `\`${P}payment_orders\``,
};
const n2 = (v) => {
	const [i, f] = D(v || 0).toFixed(2).split(".");
	return `${i.replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0")},${f}`;
};
const dt = (d) => (d ? ymd(d).split("-").reverse().join(".") : "");
const qty = (v) => D(v || 0).toString().replace(".", ",");
const person = (u) => [u.last_name, u.first_name, u.patronymic].filter(Boolean).join(" ");
const notFound = () => httpErr(404, "modules.accountingUA.e.not_found");
const filled = (list) => list.filter(([, v]) => v !== "" && v != null);
const commission = (org, mvo) => [[L.signs.head, ""], [L.signs.member, ""], [L.signs.member, ""], [L.signs.mvo, mvo || ""], [L.signs.accountant, org.accountant]];

/* ═══ Основні засоби ═══ */
async function assetBase(idOrg, id) {
	const [[a]] = await pool.query(
		`SELECT a.*, d.name AS department, u.last_name, u.first_name, u.patronymic, s.name AS supplier FROM ${T.a} a
		   LEFT JOIN ${T.d} d ON d.id = a.id_department LEFT JOIN ${T.u} u ON u.id = a.id_employee LEFT JOIN ${T.sup} s ON s.id = a.id_supplier WHERE a.id = ? AND a.id_organization = ?`,
		[Number(id), idOrg]
	);
	if (!a) throw notFound();
	return a;
}
const assetFields = (a) => [[L.f.asset, a.name], [L.f.code, a.code], [L.f.serial, a.serial || ""], [L.f.group, a.group_name || ""]];
const stateAt = (a, date, before) => require("../../../controllers/accounting/assets").stateOf(pool, a, date, before);

/** Введення в експлуатацію: вартість і строк на дату введення */
async function assetIn(org, info, id) {
	const a = await assetBase(org.id, id);
	if (!a.date_in_service) throw notFound();
	return {
		...L.fa_in, number: a.code, date: ymd(a.date_in_service), approve: true,
		fields: filled([...assetFields(a), [L.f.supplier, a.supplier || ""], [L.f.acquired, dt(a.date_acquired)], [L.f.cost, n2(a.cost)], [L.f.salvage, n2(a.salvage)], [L.f.useful, a.useful_months || ""], [L.f.method, L.method[a.method] || a.method], [L.f.department, a.department || ""], [L.f.employee, person(a)]]),
		signs: commission(info, person(a)),
	};
}
/** Подія картки: переміщення, модернізація, переоцінка, списання, консервація */
async function assetEvent(org, info, id) {
	const [[e]] = await pool.query(
		`SELECT e.*, d1.name AS dep_from, d2.name AS dep_to, TRIM(CONCAT_WS(' ', u1.last_name, u1.first_name, u1.patronymic)) AS emp_from, TRIM(CONCAT_WS(' ', u2.last_name, u2.first_name, u2.patronymic)) AS emp_to
		   FROM ${T.ev} e JOIN ${T.a} a ON a.id = e.id_asset LEFT JOIN ${T.d} d1 ON d1.id = e.id_department_from LEFT JOIN ${T.d} d2 ON d2.id = e.id_department_to LEFT JOIN ${T.u} u1 ON u1.id = e.id_employee_from LEFT JOIN ${T.u} u2 ON u2.id = e.id_employee_to
		  WHERE e.id = ? AND a.id_organization = ?`,
		[Number(id), org.id]
	);
	if (!e || !L[`fa_${e.type}`]) throw notFound();
	const a = await assetBase(org.id, e.id_asset);
	const date = ymd(e.date_event);
	// Вартість після події; амортизація — до місяця події (наступних нарахувань на дату акта ще не було)
	const st = await stateAt(a, date, date.slice(0, 7));
	const sums = [[L.f.cost, n2(st.cost)], [L.f.accumulated, n2(st.accumulated)], [L.f.book, n2(st.book)]];
	const move = e.type === "transfer";
	return {
		...L[`fa_${e.type}`], number: `${a.code}/${e.id}`, date, approve: true, void: e.status !== "posted",
		fields: filled([
			...assetFields(a), [L.f.in_service, dt(a.date_in_service)],
			...(move ? [[L.f.from, [e.dep_from, e.emp_from].filter(Boolean).join(", ") || "—"], [L.f.to, [e.dep_to, e.emp_to].filter(Boolean).join(", ") || "—"]] : [[L.f.department, a.department || ""]]),
			...(e.amount != null ? [[L.f.event_amount, n2(e.amount)]] : []), ...sums, ...(e.proceeds != null ? [[L.f.proceeds, n2(e.proceeds)]] : []),
		]),
		note: e.note || "",
		signs: move ? [[L.signs.handed, e.emp_from || ""], [L.signs.accepted, e.emp_to || ""], [L.signs.accountant, info.accountant]] : commission(info, person(a)),
	};
}
async function assetCard(org, info, id) {
	const a = await assetBase(org.id, id);
	const [ev] = await pool.query(`SELECT * FROM ${T.ev} WHERE id_asset = ? AND status = 'posted' AND type <> 'units' ORDER BY date_event, id`, [a.id]);
	const [dep] = await pool.query(`SELECT LEFT(period, 4) AS y, SUM(amount) AS s FROM ${T.dep} WHERE id_asset = ? GROUP BY LEFT(period, 4) ORDER BY y`, [a.id]);
	const today = ymd(new Date());
	const st = await stateAt(a, today);
	let acc = D(a.opening_accumulated || 0);
	return {
		...L.fa_card, number: a.code, date: today,
		fields: filled([...assetFields(a), [L.f.supplier, a.supplier || ""], [L.f.acquired, dt(a.date_acquired)], [L.f.in_service, dt(a.date_in_service)], [L.f.useful, a.useful_months || ""], [L.f.method, L.method[a.method] || a.method], [L.f.salvage, n2(a.salvage)], [L.f.department, a.department || ""], [L.f.employee, person(a)], [L.f.cost, n2(st.cost)], [L.f.accumulated, n2(st.accumulated)], [L.f.book, n2(st.book)]]),
		tables: [
			{ title: L.fa_card.events, head: [{ t: L.f.date }, { t: L.f.event }, { t: L.f.event_amount, num: true }, { t: L.f.note }], rows: ev.map((e) => [dt(e.date_event), L.event[e.type] || e.type, e.amount == null ? (e.proceeds == null ? "" : n2(e.proceeds)) : n2(e.amount), e.note || ""]) },
			{ title: L.fa_card.depreciation, head: [{ t: L.fa_card.year }, { t: L.f.amount, num: true }, { t: L.fa_card.at_end, num: true }], rows: dep.map((x) => ((acc = acc.plus(x.s)), [x.y, n2(x.s), n2(acc)])) },
		].filter((t) => t.rows.length),
		signs: [[L.signs.compiled, ""], [L.signs.accountant, info.accountant]],
	};
}

/* ═══ Бухгалтерська довідка ═══ */
async function memo(org, info, id, req) {
	const { journal: j, lines } = await require("../../../controllers/accounting/journal").get(req, id, "uk");
	if (Number(j.id_organization) !== Number(org.id)) throw notFound();
	const dims = (l) => (l || []).map((d) => d.name).join(", ");
	return {
		...L.memo, number: j.number || `#${j.id}`, date: j.date_op, text: j.description || "", note: j.reversed_by ? L.memo.storno : ["draft", "pending"].includes(j.status) ? L.memo.draft : "",
		tables: [
			{
				head: [{ t: L.memo.n }, { t: L.memo.dt }, { t: L.memo.ct }, { t: `${L.memo.sum}, ${j.currency}`, num: true }, { t: L.memo.comment }],
				rows: lines.map((l) => [l.line_no, [`${l.dt_code} ${l.dt_name}`, dims(l.dt_dims_list)].filter(Boolean).join(" / "), [`${l.ct_code} ${l.ct_name}`, dims(l.ct_dims_list)].filter(Boolean).join(" / "), n2(l.amount), [l.currency ? `${n2(l.amount_cur)} ${l.currency}` : "", l.comment || ""].filter(Boolean).join(" · ")]),
				foot: ["", "", L.memo.total, n2(j.total), ""],
			},
		],
		signs: [[L.signs.compiled, j.author || ""], [L.signs.accountant, info.accountant]],
	};
}

/* ═══ Запаси ═══ */
async function stockDoc(org, info, id) {
	const [[d]] = await pool.query(
		`SELECT d.*, w.name AS warehouse, w2.name AS warehouse_to, dp.name AS department, TRIM(CONCAT_WS(' ', u.last_name, u.first_name, u.patronymic)) AS employee
		   FROM ${T.sd} d JOIN ${T.wh} w ON w.id = d.id_warehouse LEFT JOIN ${T.wh} w2 ON w2.id = d.id_warehouse_to LEFT JOIN ${T.d} dp ON dp.id = d.id_department LEFT JOIN ${T.u} u ON u.id = d.id_employee WHERE d.id = ? AND (w.id_organization = ? OR w.id_organization IS NULL)`,
		[Number(id), org.id]
	);
	if (!d || !["writeoff", "transfer", "inventory", "revaluation", "issue", "processing"].includes(d.type)) throw notFound();
	const [items] = await pool.query(
		`SELECT i.*, p.sku, (SELECT x.name FROM ${T.pd} x WHERE x.id_product = i.id_product ORDER BY x.id_lang LIMIT 1) AS name FROM ${T.si} i LEFT JOIN ${T.pr} p ON p.id = i.id_product WHERE i.id_document = ? ORDER BY i.id`,
		[d.id]
	);
	// Облікова вартість рухів цього документа; сторнування скасованого документа — окремі рухи з протилежним знаком
	const [vals] = await pool.query(`SELECT m.id_product, m.id_variant, SUM(ABS(v.amount)) AS s, SUM(ABS(v.qty)) AS q FROM ${T.mv} m JOIN ${T.val} v ON v.id_movement = m.id WHERE m.ref_type = 'stock_document' AND m.ref_id = ? AND m.field = 'on_hand' GROUP BY m.id_product, m.id_variant`, [d.id]);
	const unit = new Map(vals.filter((v) => D(v.q).sign() > 0).map((v) => [`${v.id_product}:${v.id_variant}`, D(v.s).div(v.q)]));
	const priceOf = (i) => unit.get(`${i.id_product}:${i.id_variant}`) || (i.cost_price == null ? null : D(i.cost_price));
	const S = L.st;
	const base = { ...L[`st_${d.type}`], number: d.number, date: ymd(d.date_document), void: d.status === "cancelled", fields: filled([[L.f.warehouse, d.warehouse], [L.f.warehouse_to, d.warehouse_to || ""], [L.f.department, d.department || ""], [L.f.employee, d.employee || ""]]), note: d.comment || "" };
	if (d.type === "inventory") {
		let plus = D(0);
		let minus = D(0);
		const rows = items.map((i, n) => {
			const p = priceOf(i);
			const book = i.qty_expected == null ? null : D(i.qty_expected);
			const diff = book === null ? null : D(i.qty).minus(book);
			const sum = diff === null || p === null ? null : diff.times(p).round(2);
			if (sum) sum.sign() > 0 ? (plus = plus.plus(sum)) : (minus = minus.plus(sum.abs()));
			return [n + 1, i.name || "", i.sku || "", book === null ? "" : qty(book), qty(i.qty), diff === null ? "" : qty(diff), p === null ? "" : n2(p), sum === null ? "" : n2(sum)];
		});
		return {
			...base, approve: true, note: d.status === "draft" ? L.st_inventory.draft : base.note,
			tables: [{ head: [{ t: S.n }, { t: S.name }, { t: S.sku }, { t: S.book, num: true }, { t: S.fact, num: true }, { t: S.diff, num: true }, { t: S.price, num: true }, { t: S.diff_sum, num: true }], rows }],
			after: [[L.st_inventory.surplus, n2(plus)], [L.st_inventory.shortage, n2(minus)]], signs: commission(info, ""),
		};
	}
	if (d.type === "revaluation") {
		const R = L.st_revaluation;
		let down = D(0);
		let up = D(0);
		const rows = items.map((i, n) => {
			const diff = i.cost_before == null ? null : D(i.cost_price || 0).minus(i.cost_before).times(i.qty).round(2);
			if (diff) diff.sign() < 0 ? (down = down.plus(diff.abs())) : (up = up.plus(diff));
			return [n + 1, i.name || "", i.sku || "", qty(i.qty), i.cost_before == null ? "" : n2(i.cost_before), n2(i.cost_price), diff === null ? "" : n2(diff)];
		});
		return {
			...base, approve: true, tables: [{ head: [{ t: S.n }, { t: S.name }, { t: S.sku }, { t: S.qty, num: true }, { t: R.before, num: true }, { t: R.after, num: true }, { t: S.diff_sum, num: true }], rows }],
			after: [[R.down, n2(down)], [R.up, n2(up)]], signs: commission(info, ""),
		};
	}
	if (d.type === "processing") {
		const R = L.st_processing;
		const head = [{ t: S.n }, { t: S.name }, { t: S.sku }, { t: S.qty, num: true }, { t: S.price, num: true }, { t: S.sum, num: true }];
		const part = (role) => {
			let sum = D(0);
			const list = items.filter((i) => i.role === role);
			const rows = list.map((i, n) => {
				const p = priceOf(i);
				const s = p === null ? null : D(i.qty).times(p).round(2);
				if (s) sum = sum.plus(s);
				return [n + 1, i.name || "", i.sku || "", qty(i.qty), p === null ? "" : n2(p), s === null ? "" : n2(s)];
			});
			return { title: R[role], head, rows, foot: ["", S.total, "", "", "", n2(sum)] };
		};
		return { ...base, tables: [part("in"), part("out")], after: [[R.fee, n2(d.fee_amount || 0)]], signs: [[L.signs.released, ""], [L.signs.accepted, ""], [L.signs.accountant, info.accountant]] };
	}
	let total = D(0);
	const rows = items.map((i, n) => {
		const p = priceOf(i);
		const sum = p === null ? null : D(i.qty).times(p).round(2);
		if (sum) total = total.plus(sum);
		return [n + 1, i.name || "", i.sku || "", qty(i.qty), p === null ? "" : n2(p), sum === null ? "" : n2(sum)];
	});
	return {
		...base, approve: d.type === "writeoff",
		tables: [{ head: [{ t: S.n }, { t: S.name }, { t: S.sku }, { t: S.qty, num: true }, { t: S.price, num: true }, { t: S.sum, num: true }], rows, foot: ["", S.total, "", "", "", n2(total)] }],
		signs: d.type === "writeoff" ? commission(info, "") : [[L.signs.director, info.director], [L.signs.accountant, info.accountant], [L.signs.released, ""], [L.signs.accepted, d.type === "issue" ? d.employee || "" : ""]],
	};
}

/* ═══ Каса ═══ */
async function cashInventory(org, info, id, date, words) {
	if (!isDate(date)) throw httpErr(400, "modules.accountingUA.e.date");
	const [[a]] = await pool.query(`SELECT id, name, currency FROM ${T.ma} WHERE id = ? AND id_organization = ? AND type = 'cash'`, [Number(id), org.id]);
	if (!a) throw notFound();
	const bal = (await require("../../../controllers/finance/money").balances([Number(a.id)], date)).get(Number(a.id)) || D(0);
	const C = L.cash_inv;
	return {
		...C, number: "", date, approve: true, fields: [[L.f.account, `${a.name}, ${a.currency}`]],
		tables: [{ head: [{ t: C.kind }, { t: `${C.sum}, ${a.currency}`, num: true }, { t: L.f.words }], rows: [[C.fact, "", ""], [C.book, n2(bal), words(D(bal).toFixed(2), a.currency)], [C.surplus, "", ""], [C.shortage, "", ""]] }],
		after: [[C.explain, ""], [C.decision, ""]], signs: [[L.signs.head, ""], [L.signs.member, ""], [L.signs.member, ""], [L.signs.cashier, info.cashier]],
	};
}

/* ═══ Платіжна інструкція ═══ */
async function payment(org, info, id, words) {
	const [[p]] = await pool.query(`SELECT p.*, b.account_number, b.bank_name FROM ${T.po} p JOIN ${T.ma} a ON a.id = p.id_account LEFT JOIN \`${P}organizations_bank_accounts\` b ON b.id = a.id_bank_account WHERE p.id = ? AND p.id_organization = ?`, [Number(id), org.id]);
	if (!p) throw notFound();
	const m = typeof p.meta === "string" ? JSON.parse(p.meta) : p.meta || {};
	const F = L.pay;
	const purpose = require("./bankfiles").taxPurpose({ meta: p.kind === "tax" ? m : {}, purpose: p.purpose });
	return {
		...F, number: String(p.number), date: ymd(p.date_doc), void: p.status === "cancelled", stamp: p.status === "cancelled" ? F.cancelled : null,
		fields: filled([
			[F.payer, info.name], [F.payer_code, info.code], [F.payer_account, p.account_number || ""], [F.payer_bank, p.bank_name || ""], [F.actual_name, m.actual_name || ""], [F.actual_code, m.actual_code || ""],
			[F.receiver, p.receiver_name], [F.receiver_code, p.receiver_code || ""], [F.receiver_account, p.receiver_account], [F.receiver_bank, p.receiver_bank || ""],
			[F.amount, `${n2(p.amount)} ${p.currency}`], [F.words, words(D(p.amount).toFixed(2), p.currency)], [F.purpose, purpose], [F.value, dt(p.date_value)], [F.executed, p.status === "executed" ? dt(p.date_executed) : ""],
		]),
		signs: [[F.payer, info.signer]],
	};
}

/** Право на друк — право розділу, з якого документ */
const PERMS = { fa_in: "accounting.assets", fa_event: "accounting.assets", fa_card: "accounting.assets", memo: "accounting.journal", stock: "products.stock", cash_inv: "accounting.taxes", pay: "finance.payments" };
const KINDS = ["fa_in", "fa_event", "fa_card", "memo", "stock", "cash_inv", "pay"];
/** Дата документа потрібна для відповідальних осіб: спершу документ без них, потім — з чинними на цю дату */
async function build(kind, org, q, req, words, details) {
	const make = (info) =>
		({
			fa_in: () => assetIn(org, info, q.id), fa_event: () => assetEvent(org, info, q.id), fa_card: () => assetCard(org, info, q.id), memo: () => memo(org, info, q.id, req),
			stock: () => stockDoc(org, info, q.id), cash_inv: () => cashInventory(org, info, q.id || q.account, q.date, words), pay: () => payment(org, info, q.id, words),
		})[kind]();
	const info = await details(org, (await make({})).date);
	return { doc: await make(info), org: info };
}

module.exports = { KINDS, PERMS, L, build, n2 };
