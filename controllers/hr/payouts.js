"use strict";

/**
 * Відомості на виплату: аванс, остаточна виплата, депоновані суми.
 *   Залишок працівника = нараховано на руки в проведених розрахунках − виплачено у проведених відомостях.
 *   Проведення створює одну операцію з грошима (стаття "salary") на суму відомості без депонованих; неотримане депонується
 *   (провайдер hr_payout: 661 → 662) і видається окремою відомістю виду deposit.
 */
const db = require("./db");
const scope = require("../authorization/access-scope");
const time = require("./time");
const calc = require("./payroll-calc");
const providers = require("./providers");
const { pool, P, T, D, httpErr, isDate, ymd, monthEnd, assertOrg, userId, decimal, fullName, open } = db;
const KINDS = ["advance", "final", "deposit"];
const PEOPLE = `JOIN ${T.m} m ON m.id = l.id_employment JOIN ${T.e} e ON e.id = m.id_employee`;

async function row(req, id, q = pool, lock = false) {
	const [[r]] = await q.query(`SELECT * FROM ${T.po} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id)]);
	if (!r) throw httpErr(404, "hr.e.not_found");
	assertOrg(req, r.id_organization);
	return { ...r, id: Number(r.id), id_organization: Number(r.id_organization), date: ymd(r.date) };
}
/** Залишки до виплати: Map(працівник → { due, deposit }) */
async function balances(idOrg, q = pool, exceptId = 0) {
	const [net] = await q.query(`SELECT l.id_employment, SUM(IF(l.side = 'accrual', l.amount, -l.amount)) AS amount FROM ${T.pl} l JOIN ${T.pr} r ON r.id = l.id_payroll WHERE r.id_organization = ? AND r.status = 'posted' AND l.side IN ('accrual', 'deduction') GROUP BY l.id_employment`, [idOrg]);
	const [paid] = await q.query(`SELECT l.id_employment, o.kind, l.deposited, SUM(l.amount) AS amount FROM ${T.ol} l JOIN ${T.po} o ON o.id = l.id_payout WHERE o.id_organization = ? AND o.status = 'paid' AND o.id <> ? GROUP BY l.id_employment, o.kind, l.deposited`, [idOrg, exceptId]);
	const out = new Map();
	const at = (id) => out.get(Number(id)) || out.set(Number(id), { due: D(0), deposit: D(0) }).get(Number(id));
	for (const x of net) at(x.id_employment).due = at(x.id_employment).due.plus(x.amount);
	for (const x of paid) {
		const b = at(x.id_employment);
		if (x.kind === "deposit") b.deposit = b.deposit.minus(x.amount);
		else {
			b.due = b.due.minus(x.amount);
			if (Number(x.deposited)) b.deposit = b.deposit.plus(x.amount);
		}
	}
	return out;
}
/** Аванс: оплата за першу половину місяця за табелем, без нарахованих податків */
async function advance(idOrg, period) {
	const p = await providers.forOrg(idOrg);
	const kinds = new Map(p.absences.map((a) => [a.code, a.kind]));
	const [[saved]] = await pool.query(`SELECT data FROM ${T.ts} WHERE id_organization = ? AND period = ?`, [idOrg, period]);
	const sheet = saved ? db.json(saved.data, []) : await time.compute(idOrg, period, p, kinds);
	if (!sheet.length) return new Map();
	const [cond] = await pool.query(`SELECT * FROM ${T.c} WHERE id_employment IN (?) ORDER BY date_from, id`, [sheet.map((r) => r.id_employment)]);
	const by = time.group(cond.map(time.conditionOf), "id_employment");
	const schedules = await time.schedulesMap();
	const to = monthEnd(period);
	const holidays = await time.holidaysOf(p, `${period}-01`, to);
	const daysOff = await time.holidaysOf(p, `${period}-01`, to, "days_off");
	const net = await p.payroll.net(to);
	const rates = { night: "0", overtime: "0", offday: "0", idle: "0" };
	const byCode = new Map(p.absences.map((a) => [a.code, a]));
	return new Map(sheet.map((r) => [r.id_employment, calc.sum(calc.worked({ period, conditions: by.get(r.id_employment) || [], schedules, holidays, daysOff, rates, kinds: byCode, days: r.days.map((d, i) => (i < 15 ? d : null)) })).times(net).round(2)]));
}

async function list(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	if (!time.isPeriod(b.period)) throw httpErr(400, "hr.e.period");
	const [rows] = await pool.query(`SELECT o.*, COALESCE(SUM(l.amount), 0) AS amount, COALESCE(SUM(IF(l.deposited = 1, l.amount, 0)), 0) AS deposited, COUNT(l.id) AS n FROM ${T.po} o LEFT JOIN ${T.ol} l ON l.id_payout = o.id WHERE o.id_organization = ? AND o.period = ? GROUP BY o.id ORDER BY o.date, o.id`, [idOrg, b.period]);
	const bal = await balances(idOrg);
	const total = (k) => [...bal.values()].reduce((s, x) => s.plus(x[k]), D(0)).toFixed(2);
	const [acc] = await pool.query(`SELECT id, name, type FROM \`${P}money_accounts\` WHERE id_organization = ? AND active = 1 AND type IN ('cash', 'bank') AND currency = (SELECT base_currency FROM ${T.org} WHERE id = ?) ORDER BY is_default DESC, name`, [idOrg, idOrg]);
	return { rows: rows.map((r) => ({ id: Number(r.id), kind: r.kind, date: ymd(r.date), status: r.status, amount: D(r.amount).toFixed(2), deposited: D(r.deposited).toFixed(2), n: Number(r.n) })), due: total("due"), deposit: total("deposit"), accounts: scope.filter(req, "accounts", acc).map((a) => ({ id: Number(a.id), name: a.name })) };
}
async function create(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	if (!time.isPeriod(b.period)) throw httpErr(400, "hr.e.period");
	if (!KINDS.includes(b.kind)) throw httpErr(400, "hr.e.type");
	if (!isDate(b.date)) throw httpErr(400, "hr.e.dates");
	const bal = await balances(idOrg);
	let sums;
	if (b.kind === "advance") {
		const [[done]] = await pool.query(`SELECT 1 AS x FROM ${T.pr} WHERE id_organization = ? AND period = ? AND status = 'posted'`, [idOrg, b.period]);
		if (done) throw httpErr(409, "hr.e.advance_late");
		sums = await advance(idOrg, b.period);
		// Другий аванс місяця — лише на різницю
		const [had] = await pool.query(`SELECT l.id_employment, SUM(l.amount) AS amount FROM ${T.ol} l JOIN ${T.po} o ON o.id = l.id_payout WHERE o.id_organization = ? AND o.period = ? AND o.kind = 'advance' GROUP BY l.id_employment`, [idOrg, b.period]);
		for (const h of had) if (sums.has(Number(h.id_employment))) sums.set(Number(h.id_employment), sums.get(Number(h.id_employment)).minus(h.amount));
	} else sums = new Map([...bal].map(([id, x]) => [id, b.kind === "deposit" ? x.deposit : x.due]));
	const lines = [...sums].filter(([, v]) => v.gt(0));
	if (!lines.length) throw httpErr(400, "hr.e.payout_empty");
	const id = await db.tx(async (conn) => {
		const [r] = await conn.query(`INSERT INTO ${T.po} SET ?, date_add = NOW()`, [{ id_organization: idOrg, period: b.period, kind: b.kind, date: b.date, status: "draft", id_user: userId(req) }]);
		await conn.query(`INSERT INTO ${T.ol} (id_payout, id_employment, amount) VALUES ?`, [lines.map(([e, v]) => [r.insertId, e, v.toFixed(2)])]);
		return Number(r.insertId);
	});
	return get(req, id);
}
async function get(req, id) {
	const r = await row(req, id);
	const [lines] = await pool.query(`SELECT l.*, m.number, e.last_name, e.first_name, e.patronymic, e.iban FROM ${T.ol} l ${PEOPLE} WHERE l.id_payout = ? ORDER BY e.last_name, e.first_name, l.id`, [r.id]);
	return { item: { id: r.id, id_organization: r.id_organization, period: r.period, kind: r.kind, date: r.date, status: r.status, id_account: r.id_account ? Number(r.id_account) : null, amount: calc.sum(lines).toFixed(2), rows: lines.map((l) => ({ id: Number(l.id), name: fullName(l), number: l.number, amount: D(l.amount).toFixed(2), deposited: !!l.deposited, iban: !!l.iban })) } };
}
/** Зміна сум чернетки: [{ id, amount, deposited }]; нуль прибирає рядок */
async function save(req, b) {
	await db.tx(async (conn) => {
		const r = await row(req, b.id, conn, true);
		if (r.status !== "draft") throw httpErr(409, "hr.e.payout_paid");
		if (!isDate(b.date)) throw httpErr(400, "hr.e.dates");
		await conn.query(`UPDATE ${T.po} SET date = ?, id_account = ? WHERE id = ?`, [b.date, Number(b.id_account) || null, r.id]);
		for (const l of b.rows || []) {
			const amount = decimal(l.amount, 2) || "0.00";
			if (D(amount).isZero()) await conn.query(`DELETE FROM ${T.ol} WHERE id = ? AND id_payout = ?`, [Number(l.id), r.id]);
			else await conn.query(`UPDATE ${T.ol} SET amount = ?, deposited = ? WHERE id = ? AND id_payout = ?`, [amount, l.deposited && r.kind === "final" ? 1 : 0, Number(l.id), r.id]);
		}
	});
	return get(req, b.id);
}
async function remove(req, id) {
	const r = await row(req, id);
	if (r.status !== "draft") throw httpErr(409, "hr.e.payout_paid");
	await pool.query(`DELETE FROM ${T.po} WHERE id = ? AND status = 'draft'`, [r.id]);
	return {};
}
const enqueue = (q, id) => require("../accounting/posting").enqueue(q, "hr_payout", id);
async function pay(req, id) {
	let op = null;
	await db.tx(async (conn) => {
		const r = await row(req, id, conn, true);
		if (r.status !== "draft") throw httpErr(409, "hr.e.payout_paid");
		await require("../accounting/periods").assertOpen(req, r.id_organization, r.date);
		const [lines] = await conn.query(`SELECT * FROM ${T.ol} WHERE id_payout = ?`, [r.id]);
		if (!lines.length) throw httpErr(400, "hr.e.payout_empty");
		// Дві відомості на той самий залишок: друга не пройде
		if (r.kind !== "advance") {
			const bal = await balances(r.id_organization, conn, r.id);
			for (const l of lines) if (D(l.amount).gt((bal.get(Number(l.id_employment)) || { due: 0, deposit: 0 })[r.kind === "deposit" ? "deposit" : "due"])) throw httpErr(409, "hr.e.payout_over");
		}
		const cash = calc.sum(lines.filter((l) => !Number(l.deposited)));
		if (!cash.isZero()) {
			const [[a]] = await conn.query(`SELECT id, currency FROM \`${P}money_accounts\` WHERE id = ? AND id_organization = ? AND active = 1`, [Number(r.id_account) || 0, r.id_organization]);
			if (!a) throw httpErr(400, "hr.e.payout_account");
			scope.assert(req, "accounts", a.id);
			op = await require("../finance/money").insertSystem(conn, { id_organization: r.id_organization, type: "payment", op_date: `${r.date} 12:00:00`, id_account: a.id, amount: cash.toFixed(2), currency: a.currency, item_code: "salary", source: "payroll", source_ref: `${r.id}:${Date.now().toString(36)}`, description: `${req.__(`hr.po.${r.kind}`)} ${r.period}`, id_user: userId(req) });
		}
		await conn.query(`UPDATE ${T.po} SET status = 'paid', id_operation = ? WHERE id = ?`, [op ? op.id : null, r.id]);
		await enqueue(conn, r.id);
	});
	if (op) await require("../finance/settlements").syncMoneyOpNow(op.id);
	return get(req, id);
}
async function cancel(req, id) {
	let op = null;
	await db.tx(async (conn) => {
		const r = await row(req, id, conn, true);
		if (r.status !== "paid") throw httpErr(409, "hr.e.payout_draft");
		await require("../accounting/periods").assertOpen(req, r.id_organization, r.date);
		// Депоновані цієї відомості вже видано — спершу скасувати видачу
		const bal = await balances(r.id_organization, conn, r.id);
		if ([...bal.values()].some((x) => x.deposit.sign() < 0)) throw httpErr(409, "hr.e.payout_deposit");
		op = r.id_operation;
		if (op) await conn.query(`UPDATE \`${P}money_operations\` SET status = 'void', void_reason = ?, date_edit = NOW() WHERE id = ?`, [`payroll ${r.id}`, op]);
		await conn.query(`UPDATE ${T.po} SET status = 'draft', id_operation = NULL WHERE id = ?`, [r.id]);
		await enqueue(conn, r.id);
	});
	if (op) await require("../finance/settlements").syncMoneyOpNow(op);
	return get(req, id);
}
/** Файл зарплатного проєкту: CSV з IBAN і податковими номерами, без депонованих */
async function bankFile(req, id) {
	const r = await row(req, id);
	const [lines] = await pool.query(`SELECT l.amount, m.number, e.last_name, e.first_name, e.patronymic, e.iban, e.tax_id FROM ${T.ol} l ${PEOPLE} WHERE l.id_payout = ? AND l.deposited = 0 ORDER BY e.last_name, e.first_name, l.id`, [r.id]);
	const bad = lines.filter((l) => !l.iban).map((l) => l.last_name);
	if (bad.length) throw httpErr(400, "hr.e.payout_iban", { list: bad.slice(0, 5).join(", ") });
	// Клітинка, що починається зі знаку формули, не має виконатися в табличному редакторі
	const cell = (v) => `"${String(v).replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"`;
	const out = [["IBAN", "TAX_ID", "NAME", "AMOUNT"], ...lines.map((l) => [open(l.iban), open(l.tax_id), fullName(l), D(l.amount).toFixed(2)])].map((x) => x.map(cell).join(";")).join("\r\n");
	return { file: `payout_${r.period}_${r.kind}_${r.id}.csv`, content: `\uFEFF${out}\r\n` };
}

require("../accounting/posting").registerProvider("hr_payout", {
	docTypes: ["payroll_deposit"],
	async load(id) {
		await db.ready();
		const [[r]] = await pool.query(`SELECT * FROM ${T.po} WHERE id = ?`, [Number(id)]);
		if (!r || r.status !== "paid") return [];
		const [lines] = await pool.query(`SELECT amount, deposited FROM ${T.ol} WHERE id_payout = ?`, [r.id]);
		const release = r.kind === "deposit";
		const amount = calc.sum(release ? lines : lines.filter((l) => Number(l.deposited)));
		const date = ymd(r.date);
		return amount.isZero() ? [] : [{ doc_type: "payroll_deposit", ref: String(r.id), id_organization: Number(r.id_organization), date, date_doc: date, description: r.period, vars: { pay: { period: r.period, amount: amount.toFixed(2), release } } }];
	},
	async list(from, to, idOrg) {
		await db.ready();
		const [rows] = await pool.query(`SELECT id FROM ${T.po} WHERE date BETWEEN ? AND ?${idOrg ? " AND id_organization = ?" : ""}`, [from, to, ...(idOrg ? [idOrg] : [])]);
		return rows.map((r) => Number(r.id));
	},
});

module.exports = { KINDS, balances, list, create, get, save, remove, pay, cancel, bankFile };
