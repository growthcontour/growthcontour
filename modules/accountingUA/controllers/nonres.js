"use strict";

/**
 * Доходи нерезидентів — юридичних осіб із джерелом в Україні (п. 141.4 ПКУ): реєстр виплат, податок і додаток ПН (J0111530),
 * окремий на кожного нерезидента, наростаючим підсумком з початку року.
 *   own_cost = 0 — податок утримано з доходу: дохід × ставка (графа 6);
 *   own_cost = 1 — податок за рахунок платника, виплата негрошова або без утримання: дохід × ставка / (100 − ставка) (графа 7).
 * Ставка — ПКУ (data/nonresident-income.json) або міжнародного договору з підставою. Проведення — документ nonresident_tax.
 *   <prefix>modules_accountingua_nonresident_income
 */
const money = require("../../../helpers/money");
const { pool, P, httpErr, isDate, ymd, pad } = require("./db");
const ROWS = require("../data/nonresident-income.json").rows;

const { D } = money;
const TN = `\`${P}modules_accountingua_nonresident_income\``;
const SP = `\`${P}products_suppliers\``;
const SOURCE = "ua_nonresident";
const FORM = "J0111530";
const str = (v, n) => String(v === null || v === undefined ? "" : v).trim().slice(0, n);

let ready = null;
function ensure() {
	if (!ready)
		ready = pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${TN} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  date DATE NOT NULL COMMENT 'Виплата',
			  id_supplier INT UNSIGNED NULL,
			  name VARCHAR(255) NOT NULL,
			  address VARCHAR(500) NOT NULL,
			  code VARCHAR(64) NULL COMMENT 'Код у країні резиденції',
			  country_name VARCHAR(100) NOT NULL,
			  country_code CHAR(3) NOT NULL COMMENT 'Цифровий код країни',
			  offshore TINYINT(1) NOT NULL DEFAULT 0,
			  row_code TINYINT UNSIGNED NOT NULL COMMENT 'Рядок додатка ПН',
			  amount DECIMAL(18,2) NOT NULL COMMENT 'Гривні за курсом НБУ',
			  rate DECIMAL(7,3) NOT NULL,
			  treaty VARCHAR(500) NULL COMMENT 'Міжнародний договір і норма',
			  own_cost TINYINT(1) NOT NULL DEFAULT 0,
			  tax DECIMAL(18,2) NOT NULL,
			  bond JSON NULL COMMENT 'Рядок 18: дата придбання, ціна, номінал',
			  note VARCHAR(500) NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_org (id_organization, date)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: доходи нерезидентів, додаток ПН'`
			)
			.catch((e) => {
				ready = null;
				throw e;
			});
	return ready;
}
const taxOf = (amount, rate, own) => (own ? D(amount).times(rate).div(D(100).minus(rate), 6) : D(amount).times(rate).div(100, 6)).round(2).toFixed(2);
const shape = (x) => ({
	id: Number(x.id), date: ymd(x.date), id_supplier: x.id_supplier ? Number(x.id_supplier) : null, name: x.name, address: x.address, code: x.code || "", country_name: x.country_name, country_code: x.country_code, offshore: !!Number(x.offshore), row: Number(x.row_code), amount: D(x.amount).toFixed(2), rate: D(x.rate).toString(), treaty: x.treaty || "", own_cost: !!Number(x.own_cost), tax: D(x.tax).toFixed(2),
	bond: typeof x.bond === "string" ? JSON.parse(x.bond) : x.bond || null, note: x.note || "",
});
async function rows(idOrg, from, to) {
	await ensure();
	const [r] = await pool.query(`SELECT * FROM ${TN} WHERE id_organization = ? AND date BETWEEN ? AND ? ORDER BY date DESC, id DESC`, [idOrg, from, to]);
	return r.map(shape);
}
/** Реєстр року і виплати іноземним постачальникам, яких немає в реєстрі за ту саму дату */
async function list(org, year) {
	const y = Number(year);
	const own = await rows(org.id, `${y}-01-01`, `${y}-12-31`);
	const [ops] = await pool.query(`SELECT o.id, o.op_date, o.currency, o.amount, o.amount_base, s.id AS id_supplier, s.name, s.address, s.country, s.tax_number FROM \`${P}money_operations\` o JOIN ${SP} s ON s.id = o.id_supplier WHERE o.id_organization = ? AND o.status = 'posted' AND o.type = 'payment' AND s.country IS NOT NULL AND s.country NOT IN ('', 'UA') AND o.op_date >= ? AND o.op_date < ? ORDER BY o.op_date DESC LIMIT 300`, [org.id, `${y}-01-01`, `${y + 1}-01-01`]);
	const known = new Set(own.map((r) => `${r.id_supplier}|${r.date}`));
	return { rows: own, hints: ops.map((o) => ({ id_supplier: Number(o.id_supplier), date: ymd(o.op_date), name: o.name, address: o.address || "", country: o.country, code: o.tax_number || "", amount: D(o.currency === "UAH" ? o.amount : o.amount_base || 0).toFixed(2) })).filter((o) => !known.has(`${o.id_supplier}|${o.date}`)) };
}
const amountOf = (v) => {
	const s = str(v, 40).replace(/\s/g, "").replace(",", ".");
	if (!money.isNumeric(s) || D(s).sign() <= 0) throw httpErr(400, "modules.accountingUA.e.amount");
	return D(s).round(2).toFixed(2);
};
const enqueue = (id) => require("../../../controllers/accounting/posting").enqueue(null, SOURCE, Number(id));
async function save(req, org, b) {
	await ensure();
	const def = ROWS.find((r) => r.row === Number(b.row));
	if (!def) throw httpErr(400, "modules.accountingUA.e.report_code");
	if (!isDate(b.date)) throw httpErr(400, "modules.accountingUA.e.date");
	if (!str(b.name, 255) || !str(b.address, 500) || !str(b.country_name, 100) || !/^\d{3}$/.test(str(b.country_code, 3))) throw httpErr(400, "modules.accountingUA.e.nonres_card");
	let bond = null;
	let amount;
	if (def.row === 18) {
		// Прибуток за дисконтною облігацією — різниця між номіналом і ціною придбання
		if (!isDate(b.bond_date) || b.bond_date > b.date) throw httpErr(400, "modules.accountingUA.e.date");
		bond = { date: b.bond_date, price: amountOf(b.bond_price), nominal: amountOf(b.bond_nominal) };
		amount = amountOf(D(bond.nominal).minus(bond.price).toString());
	} else amount = amountOf(b.amount);
	let rate = def.rate;
	const other = str(b.rate, 10).replace(",", ".");
	if (!def.exempt && other !== "" && !(money.isNumeric(other) && D(other).minus(rate).isZero())) {
		if (!money.isNumeric(other) || D(other).sign() < 0 || D(other).gte(100)) throw httpErr(400, "modules.accountingUA.e.amount");
		if (!str(b.treaty, 500)) throw httpErr(400, "modules.accountingUA.e.person_treaty");
		rate = other;
	}
	const own = b.own_cost && !def.exempt ? 1 : 0;
	const row = {
		date: b.date, id_supplier: Number(b.id_supplier) || null, name: str(b.name, 255), address: str(b.address, 500), code: str(b.code, 64) || null, country_name: str(b.country_name, 100), country_code: str(b.country_code, 3), offshore: b.offshore ? 1 : 0, row_code: def.row, amount, rate, treaty: str(b.treaty, 500) || null, own_cost: own,
		tax: taxOf(amount, rate, own), bond: bond ? JSON.stringify(bond) : null, note: str(b.note, 500) || null,
	};
	const periods = require("../../../controllers/accounting/periods");
	await periods.assertOpen(req, org.id, b.date);
	let id = Number(b.id) || 0;
	if (id) {
		const [[old]] = await pool.query(`SELECT date FROM ${TN} WHERE id = ? AND id_organization = ?`, [id, org.id]);
		if (!old) throw httpErr(404, "modules.accountingUA.e.not_found");
		await periods.assertOpen(req, org.id, ymd(old.date));
		await pool.query(`UPDATE ${TN} SET ? WHERE id = ?`, [row, id]);
	} else id = (await pool.query(`INSERT INTO ${TN} SET ?, date_add = NOW()`, [{ id_organization: org.id, ...row }]))[0].insertId;
	await enqueue(id);
	return list(org, b.date.slice(0, 4));
}
async function remove(req, org, id) {
	await ensure();
	const [[x]] = await pool.query(`SELECT date FROM ${TN} WHERE id = ? AND id_organization = ?`, [Number(id) || 0, org.id]);
	if (!x) throw httpErr(404, "modules.accountingUA.e.not_found");
	await require("../../../controllers/accounting/periods").assertOpen(req, org.id, ymd(x.date));
	await pool.query(`DELETE FROM ${TN} WHERE id = ?`, [Number(id)]);
	await enqueue(id);
	return list(org, ymd(x.date).slice(0, 4));
}

/* ═══ Додаток ПН ═══ */
const dmy = (s) => `${s.slice(8, 10)}${s.slice(5, 7)}${s.slice(0, 4)}`;
/** Поля додатка для кожного нерезидента: [{ name, tax, values }]; суми — цілі гривні */
function annexes(list_) {
	const by = new Map();
	for (const r of [...list_].reverse()) {
		const k = [r.name, r.code, r.country_code].join("|").toUpperCase();
		(by.get(k) || by.set(k, []).get(k)).push(r);
	}
	const int = (v) => D(v).round(0);
	return [...by.values()].map((items) => {
		const last = items[items.length - 1];
		const v = { HNAMENR: last.name, HLOCNR: last.address, HTINNR: last.code || "-", H01G2S: last.country_name, H01G2: last.country_code };
		if (items.some((r) => r.offshore)) v.H01G3 = "1";
		const total = { 3: D(0), 6: D(0), 7: D(0), 8: D(0) };
		for (const def of ROWS) {
			const own = items.filter((r) => r.row === def.row);
			if (!own.length) continue;
			const f = `R01${pad(def.row)}G`;
			const g3 = int(own.reduce((s, r) => s.plus(r.amount), D(0)));
			v[`${f}3`] = g3.toFixed(0);
			total[3] = total[3].plus(g3);
			if (def.exempt) continue;
			const sum = (flag) => int(own.filter((r) => r.own_cost === flag).reduce((s, r) => s.plus(r.tax), D(0)));
			const [g6, g7] = [sum(false), sum(true)];
			const treaty = own.find((r) => !D(r.rate).minus(def.rate).isZero());
			if (treaty) v[`${f}5`] = int(treaty.rate).toFixed(0);
			if (!g6.isZero() || !own.some((r) => r.own_cost)) v[`${f}6`] = g6.toFixed(0);
			if (!g7.isZero()) v[`${f}7`] = g7.toFixed(0);
			v[`${f}8`] = g6.plus(g7).toFixed(0);
			total[6] = total[6].plus(g6);
			total[7] = total[7].plus(g7);
			total[8] = total[8].plus(g6).plus(g7);
		}
		for (const g of [3, 6, 7, 8]) v[`R0133G${g}`] = total[g].toFixed(0);
		const bonds = items.filter((r) => r.bond);
		if (bonds.length) {
			Object.assign(v, { T2RXXXXG2D: bonds.map((r) => dmy(r.bond.date)), T2RXXXXG3: bonds.map((r) => int(r.bond.price).toFixed(0)), T2RXXXXG4: bonds.map((r) => int(r.bond.nominal).toFixed(0)), T2RXXXXG5: bonds.map((r) => int(r.amount).toFixed(0)), T2RXXXXG6: bonds.map((r) => int(r.tax).toFixed(0)) });
			v.R0218G5 = v.R0118G3;
			v.R0218G6 = v.R0118G8;
		}
		const treaties = [...new Set(items.map((r) => r.treaty).filter(Boolean))];
		if (treaties.length) v.R0304G1S = treaties.join("; ");
		return { name: last.name, tax: total[8].toFixed(0), values: v };
	});
}
/** Додатки ПН за період наростаючим підсумком */
const forPeriod = async (org, p) => annexes(await rows(org.id, `${p.year}-01-01`, p.to));

function registerProvider() {
	require("../../../controllers/accounting/posting").registerProvider(SOURCE, {
		docTypes: ["nonresident_tax"],
		async load(id) {
			await ensure();
			const [[r]] = await pool.query(`SELECT * FROM ${TN} WHERE id = ?`, [Number(id)]);
			if (!r || D(r.tax).isZero()) return [];
			const x = shape(r);
			return [{ doc_type: "nonresident_tax", ref: String(x.id), id_organization: Number(r.id_organization), date: x.date, date_doc: x.date, description: x.name, vars: { nr: { id: x.id, tax: x.tax, own_cost: x.own_cost, supplier: x.id_supplier || 0 } } }];
		},
		async list(from, to, idOrg) {
			await ensure();
			const [r] = await pool.query(`SELECT id FROM ${TN} WHERE date BETWEEN ? AND ?${idOrg ? " AND id_organization = ?" : ""}`, [from, to, ...(idOrg ? [idOrg] : [])]);
			return r.map((x) => Number(x.id));
		},
	});
}

module.exports = { ROWS, FORM, SOURCE, ensure, list, save, remove, annexes, forPeriod, registerProvider, _test: { taxOf } };
