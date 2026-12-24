"use strict";

/**
 * Виплати фізичним особам поза зарплатою (блок 15): договори цивільно-правового характеру, оренда, дивіденди, роялті, додаткові
 * блага, надміру витрачені підзвітні кошти, виплати нерезидентам. Види і ставки — data/person-income.json.
 *   Нарахування зберігає застосовані ставки; проведення — документ person_income (Дт витрати Кт 685 / 671, податки, внесок).
 *   Дохід у негрошовій формі: база податку — вартість × 100 / (100 − ставка) (п. 164.5 ПКУ), збір — з вартості; проводяться лише
 *   податки: саму видачу оформлює складський або грошовий документ.
 *   Єдиний внесок на винагороду — у межах максимальної бази місяця разом із зарплатою, що вже нарахована тій самій особі.
 *   Податковий номер та IBAN зашифровані (controllers/hr/db.js); працівник обирається з кадрів і даних не дублює.
 *   <prefix>modules_accountingua_persons        — отримувачі
 *   <prefix>modules_accountingua_person_income  — нарахування і виплати
 */
const money = require("../../../helpers/money");
const { pool, P, httpErr, isDate, ymd, pad, monthEnd } = require("./db");
const { rnokpp } = require("./validators");
const KINDS = require("../data/person-income.json").kinds;
const hr = require("../../../controllers/hr/db");

const { D } = money;
const TP = `\`${P}modules_accountingua_persons\``;
const TI = `\`${P}modules_accountingua_person_income\``;
const SOURCE = "ua_person";
const COSTS = ["admin", "sales", "overhead", "production", "other"];
const kindOf = (k) => {
	const x = KINDS.find((v) => v.kind === k);
	if (!x) throw httpErr(400, "modules.accountingUA.e.person_kind");
	return x;
};

let ready = null;
function ensure() {
	if (!ready)
		ready = (async () => {
			await hr.ready();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TP} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  id_employee INT UNSIGNED NULL COMMENT 'Працівник: ПІБ і номер — з кадрів',
			  last_name VARCHAR(100) NOT NULL DEFAULT '',
			  first_name VARCHAR(100) NOT NULL DEFAULT '',
			  patronymic VARCHAR(100) NULL,
			  gender TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '1 — чоловік, 2 — жінка',
			  country CHAR(2) NOT NULL DEFAULT 'UA' COMMENT 'Громадянство',
			  resident TINYINT(1) NOT NULL DEFAULT 1,
			  tax_id VARBINARY(255) NULL COMMENT 'Зашифровано',
			  tax_hash CHAR(64) NULL,
			  iban VARBINARY(255) NULL COMMENT 'Зашифровано',
			  note VARCHAR(500) NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_tax (id_organization, tax_hash),
			  UNIQUE KEY uq_employee (id_organization, id_employee)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: фізичні особи — отримувачі доходу'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TI} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  id_person INT UNSIGNED NOT NULL,
			  kind VARCHAR(16) NOT NULL,
			  date DATE NOT NULL COMMENT 'Нарахування',
			  contract VARCHAR(255) NULL COMMENT 'Договір, акт',
			  amount DECIMAL(18,2) NOT NULL COMMENT 'До утримання податків; у негрошовій формі — звичайна ціна',
			  in_kind TINYINT(1) NOT NULL DEFAULT 0,
			  cost VARCHAR(12) NOT NULL DEFAULT 'admin' COMMENT 'Група витрат',
			  rate_pit DECIMAL(7,3) NOT NULL DEFAULT 0,
			  rate_mil DECIMAL(7,3) NOT NULL DEFAULT 0,
			  rate_esv DECIMAL(7,3) NOT NULL DEFAULT 0,
			  base_pit DECIMAL(18,2) NOT NULL DEFAULT 0,
			  base_esv DECIMAL(18,2) NOT NULL DEFAULT 0,
			  pit DECIMAL(18,2) NOT NULL DEFAULT 0,
			  mil DECIMAL(18,2) NOT NULL DEFAULT 0,
			  esv DECIMAL(18,2) NOT NULL DEFAULT 0,
			  net DECIMAL(18,2) NOT NULL DEFAULT 0 COMMENT 'До виплати',
			  treaty VARCHAR(255) NULL COMMENT 'Нерезидент: підстава іншої ставки',
			  status VARCHAR(8) NOT NULL DEFAULT 'draft' COMMENT 'draft, posted',
			  date_paid DATE NULL,
			  id_operation INT UNSIGNED NULL COMMENT 'Операція з грошима',
			  note VARCHAR(500) NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_org (id_organization, date),
			  KEY idx_paid (id_organization, date_paid),
			  KEY idx_person (id_person)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: виплати фізичним особам'`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}

/* ═══ Розрахунок ═══ */
/**
 * k — вид, x: { amount, in_kind, rate_pit (інша ставка нерезидента) }, r: { pit, dividends, mil, esv, room — залишок максимальної бази }.
 * base_pit — оподатковуваний дохід (графа 3а додатка 4ДФ).
 */
function calc(k, x, r) {
	const amount = D(x.amount);
	const ratePit = k.pit === "none" ? D(0) : D(x.rate_pit === undefined || x.rate_pit === null || x.rate_pit === "" ? (k.pit === "dividends" ? r.dividends : r.pit) : x.rate_pit);
	const rateMil = k.mil ? D(r.mil) : D(0);
	const rateEsv = k.esv ? D(r.esv) : D(0);
	const up = x.in_kind || k.gross_up;
	const basePit = up && !ratePit.isZero() ? amount.times(100).div(D(100).minus(ratePit), 6).round(2) : amount;
	const pit = basePit.times(ratePit).div(100, 6).round(2);
	const mil = amount.times(rateMil).div(100, 6).round(2);
	const room = D(r.room || 0);
	const baseEsv = k.esv ? (amount.gt(room) ? (room.sign() > 0 ? room : D(0)) : amount) : D(0);
	const esv = baseEsv.times(rateEsv).div(100, 6).round(2);
	// Надміру витрачені кошти вже в особи: виплачувати нічого, податки утримуються з інших доходів
	const net = up ? D(0) : amount.minus(pit).minus(mil);
	return { rate_pit: ratePit.toString(), rate_mil: rateMil.toString(), rate_esv: rateEsv.toString(), base_pit: basePit.toFixed(2), base_esv: baseEsv.toFixed(2), pit: pit.toFixed(2), mil: mil.toFixed(2), esv: esv.toFixed(2), net: net.toFixed(2) };
}
async function ratesFor(org, person, date, exceptId) {
	const params = require("../../../controllers/accounting/params");
	const pv = async (c, d = date) => D((await params.value(c, { date: d, country: "UA" })) || 0);
	const end = monthEnd(date);
	const prof = await require("./fop").profileAt(org.id, date);
	// Дивіденди від платника податку на прибуток — 5 %, від платника єдиного податку — 9 %
	const single = !!prof && /^single/.test(prof.regime);
	const month = [`${date.slice(0, 7)}-01`, end];
	const [[own]] = await pool.query(`SELECT COALESCE(SUM(base_esv), 0) AS s FROM ${TI} WHERE id_person = ? AND status = 'posted' AND date BETWEEN ? AND ? AND id <> ?`, [person.id, ...month, Number(exceptId) || 0]);
	const pay = person.id_employee ? await payrollBase(org.id, person.id_employee, date.slice(0, 7)) : D(0);
	const max = (await pv("UA_MIN_WAGE", end)).times(await pv("UA_ESV_MAX_BASE_MW", end));
	return { pit: await pv("UA_PIT"), dividends: await pv(single ? "UA_PIT_DIVIDENDS_OTHER" : "UA_PIT_DIVIDENDS"), mil: await pv("UA_MIL_LEVY"), esv: await pv("UA_ESV"), room: max.minus(own.s).minus(pay) };
}
/** База внеску із зарплати особи за місяць у проведених розрахунках */
async function payrollBase(idOrg, idEmployee, period) {
	const T = hr.T;
	const [rows] = await pool.query(`SELECT MAX(l.base) AS base FROM ${T.pl} l JOIN ${T.pr} r ON r.id = l.id_payroll JOIN ${T.m} m ON m.id = l.id_employment WHERE r.id_organization = ? AND r.status = 'posted' AND l.side = 'charge' AND l.type = 'social' AND l.period = ? AND m.id_employee = ?`, [idOrg, period, idEmployee]);
	return D((rows[0] && rows[0].base) || 0);
}

/* ═══ Отримувачі ═══ */
const nameOf = (x) => [x.last_name, x.first_name, x.patronymic].filter(Boolean).join(" ");
const PERSON = `SELECT p.id, p.id_organization, p.id_employee, p.resident, p.note,
	COALESCE(e.last_name, p.last_name) AS last_name, COALESCE(e.first_name, p.first_name) AS first_name, IF(e.id IS NULL, p.patronymic, e.patronymic) AS patronymic,
	IF(e.id IS NULL, p.gender, e.gender) AS gender, IF(e.id IS NULL, p.country, COALESCE(e.citizenship, 'UA')) AS country, IF(e.id IS NULL, p.tax_id, e.tax_id) AS tax_id, IF(e.id IS NULL, p.iban, e.iban) AS iban
	FROM ${TP} p LEFT JOIN ${hr.T.e} e ON e.id = p.id_employee`;
const shapePerson = (x) => ({ id: Number(x.id), id_employee: x.id_employee ? Number(x.id_employee) : null, last_name: x.last_name, first_name: x.first_name, patronymic: x.patronymic || "", name: nameOf(x), gender: Number(x.gender) || 0, country: String(x.country || "UA").toUpperCase(), resident: !!Number(x.resident), tax_id: hr.open(x.tax_id), iban: hr.open(x.iban), note: x.note || "" });
async function persons(idOrg) {
	await ensure();
	const [rows] = await pool.query(`${PERSON} WHERE p.id_organization = ? ORDER BY last_name, first_name, p.id`, [idOrg]);
	return rows.map(shapePerson);
}
async function person(idOrg, id) {
	const [[x]] = await pool.query(`${PERSON} WHERE p.id_organization = ? AND p.id = ?`, [idOrg, Number(id) || 0]);
	if (!x) throw httpErr(404, "modules.accountingUA.e.not_found");
	return shapePerson(x);
}
/** Працівники організації, яких ще немає серед отримувачів */
async function employees(idOrg) {
	const T = hr.T;
	const [rows] = await pool.query(`SELECT DISTINCT e.id, e.last_name, e.first_name, e.patronymic FROM ${T.e} e JOIN ${T.m} m ON m.id_employee = e.id LEFT JOIN ${TP} p ON p.id_employee = e.id AND p.id_organization = m.id_organization WHERE m.id_organization = ? AND p.id IS NULL ORDER BY e.last_name, e.first_name`, [idOrg]);
	return rows.map((e) => ({ id: Number(e.id), name: nameOf(e) }));
}
const str = (v, n) => String(v === null || v === undefined ? "" : v).trim().slice(0, n);
async function savePerson(org, b) {
	await ensure();
	const id = Number(b.id) || 0;
	if (id) await person(org.id, id);
	const row = { resident: b.resident === false || b.resident === 0 ? 0 : 1, note: str(b.note, 500) || null };
	if (Number(b.id_employee)) {
		if (!(await employees(org.id)).some((e) => e.id === Number(b.id_employee)) && !id) throw httpErr(400, "modules.accountingUA.e.person_used");
		if (!id) row.id_employee = Number(b.id_employee);
	} else {
		const tax = str(b.tax_id, 32).replace(/\s/g, "").toUpperCase();
		const country = str(b.country, 2).toUpperCase() || "UA";
		if (!str(b.last_name, 100) || !str(b.first_name, 100)) throw httpErr(400, "modules.accountingUA.e.person_name");
		// Номер із десяти цифр або серія й номер паспорта особи, яка відмовилась від номера
		if (tax && !(rnokpp(tax) || /^([А-ЯІЇЄҐ]{2}\d{6}|\d{9})$/.test(tax))) throw httpErr(400, "modules.accountingUA.e.person_tax");
		if (!/^[A-Z]{2}$/.test(country)) throw httpErr(400, "modules.accountingUA.e.person_country");
		const iban = str(b.iban, 42).replace(/\s/g, "").toUpperCase();
		if (iban && !require("../../../controllers/clients/accounting").ibanValid(iban)) throw httpErr(400, "modules.accountingUA.e.person_iban");
		Object.assign(row, { last_name: str(b.last_name, 100), first_name: str(b.first_name, 100), patronymic: str(b.patronymic, 100) || null, gender: [1, 2].includes(Number(b.gender)) ? Number(b.gender) : 0, country, tax_id: hr.seal(tax), tax_hash: hr.print(tax), iban: hr.seal(iban) });
	}
	try {
		if (id) await pool.query(`UPDATE ${TP} SET ? WHERE id = ?`, [row, id]);
		else await pool.query(`INSERT INTO ${TP} SET ?, date_add = NOW()`, [{ id_organization: org.id, ...row }]);
	} catch (e) {
		if (e.code === "ER_DUP_ENTRY") throw httpErr(409, "modules.accountingUA.e.person_used");
		throw e;
	}
	return { persons: await persons(org.id), employees: await employees(org.id) };
}
async function removePerson(org, id) {
	const x = await person(org.id, id);
	const [[used]] = await pool.query(`SELECT 1 AS x FROM ${TI} WHERE id_person = ? LIMIT 1`, [x.id]);
	if (used) throw httpErr(409, "modules.accountingUA.e.person_has_income");
	await pool.query(`DELETE FROM ${TP} WHERE id = ?`, [x.id]);
	return { persons: await persons(org.id), employees: await employees(org.id) };
}

/* ═══ Нарахування ═══ */
const SUMS = ["amount", "base_pit", "base_esv", "pit", "mil", "esv", "net"];
function shape(x) {
	const out = { id: Number(x.id), id_person: Number(x.id_person), kind: x.kind, code: kindOf(x.kind).code, date: ymd(x.date), contract: x.contract || "", in_kind: !!Number(x.in_kind), cost: x.cost, treaty: x.treaty || "", status: x.status, date_paid: ymd(x.date_paid) || "", id_operation: x.id_operation ? Number(x.id_operation) : null, note: x.note || "" };
	for (const k of SUMS) out[k] = D(x[k]).toFixed(2);
	for (const k of ["rate_pit", "rate_mil", "rate_esv"]) out[k] = D(x[k]).toString();
	return out;
}
async function row(idOrg, id, q = pool, lock = false) {
	const [[x]] = await q.query(`SELECT * FROM ${TI} WHERE id = ? AND id_organization = ?${lock ? " FOR UPDATE" : ""}`, [Number(id) || 0, idOrg]);
	if (!x) throw httpErr(404, "modules.accountingUA.e.not_found");
	return shape(x);
}
async function list(org, year) {
	await ensure();
	const [rows] = await pool.query(`SELECT * FROM ${TI} WHERE id_organization = ? AND (date BETWEEN ? AND ? OR (status = 'posted' AND date_paid IS NULL AND net > 0 AND date < ?)) ORDER BY date DESC, id DESC`, [org.id, `${year}-01-01`, `${year}-12-31`, `${year}-01-01`]);
	const [acc] = await pool.query(`SELECT id, name FROM \`${P}money_accounts\` WHERE id_organization = ? AND active = 1 AND type IN ('cash', 'bank') AND currency = 'UAH' ORDER BY is_default DESC, name`, [org.id]);
	return { rows: rows.map(shape), persons: await persons(org.id), employees: await employees(org.id), accounts: acc.map((a) => ({ id: Number(a.id), name: a.name })) };
}
function amountOf(v) {
	const s = str(v, 40).replace(/\s/g, "").replace(",", ".");
	if (!money.isNumeric(s) || D(s).sign() <= 0) throw httpErr(400, "modules.accountingUA.e.amount");
	return D(s).round(2).toFixed(2);
}
async function prepare(org, b) {
	const k = kindOf(b.kind);
	const p = await person(org.id, b.id_person);
	if (!isDate(b.date)) throw httpErr(400, "modules.accountingUA.e.date");
	const x = { amount: amountOf(b.amount), in_kind: !!b.in_kind && !["civil", "entrepreneur", "travel"].includes(k.kind) };
	// Інша ставка — лише нерезиденту за міжнародним договором, з підставою
	if (String(b.rate_pit ?? "").trim() !== "" && k.pit !== "none" && !p.resident) {
		const r = str(b.rate_pit, 10).replace(",", ".");
		if (!money.isNumeric(r) || D(r).sign() < 0 || D(r).gte(100)) throw httpErr(400, "modules.accountingUA.e.amount");
		if (!str(b.treaty, 255)) throw httpErr(400, "modules.accountingUA.e.person_treaty");
		x.rate_pit = r;
	}
	return { k, p, x, sums: calc(k, x, await ratesFor(org, p, b.date, b.id)) };
}
/** Попередній розрахунок без збереження */
async function preview(org, b) {
	await ensure();
	return { sums: (await prepare(org, b)).sums };
}
async function save(req, org, b) {
	await ensure();
	if (b.id && (await row(org.id, b.id)).status !== "draft") throw httpErr(409, "modules.accountingUA.e.person_posted");
	const { k, p, x, sums } = await prepare(org, b);
	const r = { id_person: p.id, kind: k.kind, date: b.date, contract: str(b.contract, 255) || null, amount: x.amount, in_kind: x.in_kind ? 1 : 0, cost: COSTS.includes(b.cost) ? b.cost : "admin", treaty: x.rate_pit === undefined ? null : str(b.treaty, 255), note: str(b.note, 500) || null, id_user: hr.userId(req), ...sums };
	if (b.id) await pool.query(`UPDATE ${TI} SET ?, date_edit = NOW() WHERE id = ? AND status = 'draft'`, [r, Number(b.id)]);
	else await pool.query(`INSERT INTO ${TI} SET ?, date_add = NOW(), date_edit = NOW()`, [{ id_organization: org.id, ...r }]);
	return list(org, b.date.slice(0, 4));
}
const enqueue = (q, id) => require("../../../controllers/accounting/posting").enqueue(q, SOURCE, Number(id));
/** Дії: post, unpost, pay, unpay, remove */
async function act(req, org, b) {
	await ensure();
	const periods = require("../../../controllers/accounting/periods");
	let sync = null;
	let year = null;
	await hr.tx(async (conn) => {
		const x = await row(org.id, b.id, conn, true);
		year = x.date.slice(0, 4);
		const k = kindOf(x.kind);
		const need = (ok, code) => {
			if (!ok) throw httpErr(409, `modules.accountingUA.e.${code}`);
		};
		if (b.action === "post") {
			need(x.status === "draft", "person_posted");
			await periods.assertOpen(req, org.id, x.date);
			// Ставки й залишок максимальної бази могли змінитися після збереження чернетки
			const p = await person(org.id, x.id_person);
			if (!p.tax_id) throw httpErr(400, "modules.accountingUA.e.person_tax");
			const sums = calc(k, { ...x, rate_pit: x.treaty ? x.rate_pit : undefined }, await ratesFor(org, p, x.date, x.id));
			// Негрошовий дохід отримано в день нарахування
			await conn.query(`UPDATE ${TI} SET ?, date_edit = NOW() WHERE id = ?`, [{ status: "posted", ...sums, date_paid: D(sums.net).isZero() ? x.date : null }, x.id]);
		} else if (b.action === "unpost") {
			need(x.status === "posted", "person_draft");
			need(!x.date_paid || D(x.net).isZero(), "person_paid");
			await periods.assertOpen(req, org.id, x.date);
			await conn.query(`UPDATE ${TI} SET status = 'draft', date_paid = NULL, date_edit = NOW() WHERE id = ?`, [x.id]);
		} else if (b.action === "remove") {
			need(x.status === "draft", "person_posted");
			await conn.query(`DELETE FROM ${TI} WHERE id = ?`, [x.id]);
		} else if (b.action === "pay") {
			need(x.status === "posted" && !x.date_paid, "person_paid");
			if (!isDate(b.date) || b.date < x.date.slice(0, 8) + "01") throw httpErr(400, "modules.accountingUA.e.date");
			let op = null;
			// Без рахунку — лише позначка: виплату вже внесено випискою або касовим ордером
			if (Number(b.id_account) && !D(x.net).isZero()) {
				await periods.assertOpen(req, org.id, b.date);
				const [[a]] = await conn.query(`SELECT id, currency FROM \`${P}money_accounts\` WHERE id = ? AND id_organization = ? AND active = 1 AND currency = 'UAH'`, [Number(b.id_account), org.id]);
				if (!a) throw httpErr(400, "modules.accountingUA.e.person_account");
				const p = await person(org.id, x.id_person);
				op = await require("../../../controllers/finance/money").insertSystem(conn, { id_organization: org.id, type: "payment", op_date: `${b.date} 12:00:00`, id_account: a.id, amount: x.net, currency: a.currency, item_code: k.item, counterparty: p.name.slice(0, 255), source: SOURCE, source_ref: `${x.id}:${Date.now().toString(36)}`, description: [req.__(`modules.accountingUA.pi.k.${k.kind}`), x.contract].filter(Boolean).join(" · "), id_user: hr.userId(req) });
				sync = op.id;
			}
			await conn.query(`UPDATE ${TI} SET date_paid = ?, id_operation = ?, date_edit = NOW() WHERE id = ?`, [b.date, op ? op.id : null, x.id]);
		} else if (b.action === "unpay") {
			need(!!x.date_paid && !D(x.net).isZero(), "person_draft");
			if (x.id_operation) {
				await periods.assertOpen(req, org.id, x.date_paid);
				await conn.query(`UPDATE \`${P}money_operations\` SET status = 'void', void_reason = ?, date_edit = NOW() WHERE id = ?`, [`${SOURCE} ${x.id}`, x.id_operation]);
				sync = x.id_operation;
			}
			await conn.query(`UPDATE ${TI} SET date_paid = NULL, id_operation = NULL, date_edit = NOW() WHERE id = ?`, [x.id]);
		} else throw httpErr(400, "modules.accountingUA.e.status");
		if (["post", "unpost"].includes(b.action)) await enqueue(conn, x.id);
	});
	if (sync) await require("../../../controllers/finance/settlements").syncMoneyOpNow(sync);
	return list(org, year);
}

/* ═══ Дані для звіту і календаря ═══ */
/** Проведені доходи місяця нарахування або виплати: [{ …рядок, person }] */
async function forMonth(idOrg, period) {
	await ensure();
	const [from, to] = [`${period}-01`, monthEnd(`${period}-01`)];
	const [rows] = await pool.query(`SELECT * FROM ${TI} WHERE id_organization = ? AND status = 'posted' AND (date BETWEEN ? AND ? OR date_paid BETWEEN ? AND ?) ORDER BY id`, [idOrg, from, to, from, to]);
	const by = new Map((await persons(idOrg)).map((p) => [p.id, p]));
	return rows.map(shape).map((x) => ({ ...x, person: by.get(x.id_person) }));
}
/** Нараховані податки за місяцями: [{ period, type, amount }] */
async function taxTotals(idOrg, from, to) {
	await ensure();
	const [rows] = await pool.query(`SELECT DATE_FORMAT(date, '%Y-%m') AS period, SUM(pit) AS pit, SUM(mil) AS mil, SUM(esv) AS esv FROM ${TI} WHERE id_organization = ? AND status = 'posted' AND date BETWEEN ? AND ? GROUP BY DATE_FORMAT(date, '%Y-%m')`, [idOrg, `${from}-01`, monthEnd(`${to}-01`)]);
	return rows.flatMap((r) => [["income_tax", r.pit], ["levy", r.mil], ["social", r.esv]].map(([type, v]) => ({ period: r.period, type, amount: D(v).toFixed(2) })));
}
/** Оплати підприємцям-постачальникам за місяць (номер із 10 цифр), без повернень: [{ tin, name, amount }] */
async function entrepreneurs(idOrg, period) {
	const [y, m] = period.split("-").map(Number);
	const next = `${m === 12 ? y + 1 : y}-${pad(m === 12 ? 1 : m + 1)}-01`;
	const [rows] = await pool.query(
		`SELECT s.tax_number, s.name, o.type, o.currency, o.amount, o.amount_base FROM \`${P}money_operations\` o JOIN \`${P}products_suppliers\` s ON s.id = o.id_supplier
		  WHERE o.id_organization = ? AND o.status = 'posted' AND o.type IN ('payment', 'receipt') AND o.op_date >= ? AND o.op_date < ? AND (s.country IS NULL OR s.country = '' OR s.country = 'UA')`,
		[idOrg, `${period}-01`, next]
	);
	const out = new Map();
	for (const r of rows) {
		const tin = String(r.tax_number || "").replace(/\s/g, "");
		if (!rnokpp(tin)) continue;
		const x = out.get(tin) || out.set(tin, { tin, name: r.name, amount: D(0) }).get(tin);
		const v = D(r.currency === "UAH" ? r.amount : r.amount_base || 0);
		x.amount = r.type === "payment" ? x.amount.plus(v) : x.amount.minus(v);
	}
	return [...out.values()].map((x) => ({ ...x, amount: x.amount.round(2) })).filter((x) => x.amount.sign() > 0).map((x) => ({ ...x, amount: x.amount.toFixed(2) }));
}

/* ═══ Проводки ═══ */
function registerProvider() {
	require("../../../controllers/accounting/posting").registerProvider(SOURCE, {
		docTypes: ["person_income"],
		async load(id) {
			await ensure();
			const [[r]] = await pool.query(`SELECT * FROM ${TI} WHERE id = ?`, [Number(id)]);
			if (!r || r.status !== "posted") return [];
			const x = shape(r);
			const k = kindOf(x.kind);
			if (k.no_posting) return [];
			// Негрошовий дохід: вартість проводить документ видачі, тут — лише податки за рахунок підприємства
			const taxesOnly = x.in_kind || !!k.gross_up;
			return [{ doc_type: "person_income", ref: String(x.id), id_organization: Number(r.id_organization), date: x.date, date_doc: x.date, description: x.contract || "", vars: { inc: { id: x.id, kind: x.kind, cost: x.cost, dt: k.dt || "", ct: k.ct, amount: x.amount, pit: x.pit, mil: x.mil, esv: x.esv, taxes_only: taxesOnly } } }];
		},
		async list(from, to, idOrg) {
			await ensure();
			const [rows] = await pool.query(`SELECT id FROM ${TI} WHERE date BETWEEN ? AND ?${idOrg ? " AND id_organization = ?" : ""}`, [from, to, ...(idOrg ? [idOrg] : [])]);
			return rows.map((r) => Number(r.id));
		},
	});
}

module.exports = { KINDS, COSTS, SOURCE, ensure, calc, persons, person, savePerson, removePerson, list, preview, save, act, forMonth, taxTotals, entrepreneurs, registerProvider };
