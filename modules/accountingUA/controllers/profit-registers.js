"use strict";

/**
 * Реєстри до додатків БД, ТЦ і ЦП декларації з прибутку. Записи дають рядки додатка РІ і поля додатків наростаючим підсумком.
 *   charity — безоплатна допомога неприбутковим організаціям: table 2 — обмеження 4 / 8 % (пп. 140.5.9, п. 72 підрозд. 4 розд. ХХ),
 *             3 — фізкультура і спорт, 8 % (пп. 140.5.14), 6 і 7 — без обмеження, лише інформація. Обмеження — від прибутку минулого
 *             року (рядок 04 − 05 ПЗ). Рядок 3.1.9 — перевищення 4 %; якщо благодійним (ознака 0036) передано понад 4 %, діє межа
 *             8 % і рядок 4.1.25; одночасно вони не заповнюються;
 *   tp      — самостійне коригування контрольованих операцій (пп. 39.5.4): таблиця 1 — рядки 3.1.3 і 3.1.4, цінні папери — додаток ЦП;
 *   securities — цінні папери: продаж, придбання, пропорційне коригування, переоцінка. Рядок 4.1.4 — прибуток 01 − 02 − 03 − 04,
 *             рядок 4.1.3 — від'ємна переоцінка; збиток і від'ємна переоцінка минулого року — рядки 03 і 04.
 *   prev    — показники минулого року, якщо декларації за нього в системі немає.
 *   <prefix>modules_accountingua_profit_registers
 */
const money = require("../../../helpers/money");
const { pool, P, httpErr, isDate, ymd } = require("./db");
const { D } = money;
const TP = `\`${P}modules_accountingua_profit_registers\``;
const FORMS = { bd: "J0116030", tc: "J0112830", cp: "J0110330" };
/** Рядки додатка ЦП: види цінних паперів. parent — рядок, до якого входить уточнення */
const SECURITIES = [
	["1", "1", "Акції"], ["1.1", "11", "Акції корпоративних інвестиційних фондів", "1"], ["2", "2", "Облігації підприємств"], ["2.1", "21", "Цільові облігації підприємств (житлове будівництво)", "2"], ["3", "3", "Облігації внутрішніх державних позик"], ["4", "4", "Облігації зовнішніх державних позик"], ["5", "5", "Облігації місцевих позик"],
	["6", "6", "Облігації міжнародних фінансових організацій"], ["7", "7", "Іпотечні облігації"], ["8", "8", "Інвестиційні сертифікати"], ["9", "9", "Сертифікати фонду операцій з нерухомістю"], ["10", "10", "Ощадні (депозитні) сертифікати"], ["11", "110", "Інші види цінних паперів"],
].map(([code, field, name, parent]) => ({ code, field, name, parent: parent || null }));
const m = (k, req) => ({ k, type: "m", req });
const tx = (k, req, re) => ({ k, type: "t", req, re });
const KINDS = {
	charity: { fields: [{ k: "table", type: "o", options: ["2", "3", "6", "7"] }, tx("name", true), tx("edrpou", true, /^(\d{5,10}|[АБВГДЕЄЖЗИІКЛМНОПРСТУФХЦЧШЩЮЯ]{2}\d{6})$/), tx("sign", true, /^(000[1-9]|001\d|003[1-9]|004[0-8])$/), m("money"), m("goods"), m("services")] },
	tp: {
		fields: [
			{ k: "table", type: "o", options: ["1", "2"] }, { k: "side", type: "o", options: ["sale", "buy"] }, tx("name", true), tx("code"), tx("country_name", true), tx("country_code", true, /^\d{3}$/), { k: "contract_date", type: "d", req: true }, tx("contract", true), tx("op_type", true, /^\d{3}$/), tx("subject", true), tx("subject_type", true, /^([1-3]|20[1-9])$/),
			tx("uktzed", false, /^(\d{10}|\d{8}|\d{6}|\d{4}|0)$/), tx("service_code"), { k: "date_start", type: "d", req: true }, { k: "date_end", type: "d", req: true }, tx("annex_no"), tx("op_no", false, /^\d+$/), m("range"), m("amount", true), m("price"), { k: "qty", type: "m" }, tx("unit"),
		],
	},
	securities: { fields: [{ k: "op", type: "o", options: ["income", "cost", "income_adj", "cost_adj", "up", "down"] }, { k: "security", type: "o", options: SECURITIES.map((s) => s.code) }, tx("name"), { k: "amount", type: "s", req: true }] },
	prev: { fields: [m("profit"), m("loss"), m("revaluation")] },
};

let ready = null;
function ensure() {
	if (!ready)
		ready = pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${TP} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  kind VARCHAR(16) NOT NULL COMMENT 'charity, tp, securities, prev',
			  date DATE NOT NULL,
			  data JSON NOT NULL,
			  note VARCHAR(500) NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_org (id_organization, date)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: реєстри до додатків БД, ТЦ, ЦП'`
			)
			.catch((e) => {
				ready = null;
				throw e;
			});
	return ready;
}
const str = (v, n) => String(v === null || v === undefined ? "" : v).trim().slice(0, n);
function valuesOf(kind, b) {
	const out = {};
	for (const f of KINDS[kind].fields) {
		const s = str(b[f.k], 500);
		const bad = () => httpErr(400, "modules.accountingUA.e.tax_field", { field: f.k });
		if (f.type === "o") {
			if (!f.options.includes(s)) throw bad();
			out[f.k] = s;
		} else if (!s) {
			if (f.req) throw bad();
		} else if (f.type === "t") {
			if (f.re && !f.re.test(s)) throw bad();
			out[f.k] = s;
		} else if (f.type === "d") {
			if (!isDate(s)) throw bad();
			out[f.k] = s;
		} else {
			const n = s.replace(/\s/g, "").replace(",", ".");
			if (!money.isNumeric(n) || (f.type === "m" && D(n).sign() < 0)) throw httpErr(400, "modules.accountingUA.e.amount");
			out[f.k] = D(n).round(2).toFixed(2);
		}
	}
	return out;
}
const shape = (x) => ({ id: Number(x.id), kind: x.kind, date: ymd(x.date), note: x.note || "", ...(typeof x.data === "string" ? JSON.parse(x.data) : x.data) });
async function entries(idOrg, from, to) {
	await ensure();
	const [r] = await pool.query(`SELECT * FROM ${TP} WHERE id_organization = ? AND date BETWEEN ? AND ? ORDER BY date, id`, [idOrg, from, to]);
	return r.map(shape);
}
async function list(org, year) {
	const rows = await entries(org.id, `${year}-01-01`, `${year}-12-31`);
	return { rows: rows.filter((r) => r.kind !== "prev").reverse(), result: view(await forPeriod(org.id, { year: Number(year), to: `${year}-12-31` })) };
}
async function save(req, org, b) {
	await ensure();
	if (!KINDS[b.kind] || b.kind === "prev") throw httpErr(400, "modules.accountingUA.e.tax_kind");
	if (!isDate(b.date)) throw httpErr(400, "modules.accountingUA.e.date");
	const data = valuesOf(b.kind, b);
	if (b.kind === "charity" && ["money", "goods", "services"].every((k) => D(data[k] || 0).isZero())) throw httpErr(400, "modules.accountingUA.e.amount");
	const row = { kind: b.kind, date: b.date, data: JSON.stringify(data), note: str(b.note, 500) || null, id_user: require("../../../controllers/hr/db").userId(req) };
	if (b.id) {
		const [r] = await pool.query(`UPDATE ${TP} SET ? WHERE id = ? AND id_organization = ? AND kind = ?`, [row, Number(b.id), org.id, b.kind]);
		if (!r.affectedRows) throw httpErr(404, "modules.accountingUA.e.not_found");
	} else await pool.query(`INSERT INTO ${TP} SET ?, date_add = NOW()`, [{ id_organization: org.id, ...row }]);
	return list(org, b.date.slice(0, 4));
}
async function savePrev(req, org, b, year) {
	await ensure();
	const data = valuesOf("prev", b);
	await pool.query(`DELETE FROM ${TP} WHERE id_organization = ? AND kind = 'prev' AND date = ?`, [org.id, `${year}-01-01`]);
	if (Object.keys(data).length) await pool.query(`INSERT INTO ${TP} SET ?, date_add = NOW()`, [{ id_organization: org.id, kind: "prev", date: `${year}-01-01`, data: JSON.stringify(data), id_user: require("../../../controllers/hr/db").userId(req) }]);
	return list(org, year);
}
async function remove(org, id, year) {
	await ensure();
	await pool.query(`DELETE FROM ${TP} WHERE id = ? AND id_organization = ? AND kind <> 'prev'`, [Number(id) || 0, org.id]);
	return list(org, year);
}

/* ═══ Розрахунок додатків ═══ */
const int = (v) => D(v || 0).round(0);
const sumOf = (rows, k) => rows.reduce((s, r) => s.plus(r[k] || 0), D(0));
const pos = (v) => money.max(v, D(0));
/** Поля таблиць із числом 0 або порожні не подаються; колонки зберігають номери рядків */
const nz = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => (Array.isArray(v) ? v.some((x) => x !== "") : v !== "" && v !== null && v !== undefined && !(money.isNumeric(String(v)) && D(v).isZero()))));

/** Додаток БД: { ri: { "3.1.9", "4.1.25", "3.1.13" }, values, sums } */
function charityOf(rows, profitPrev) {
	const parties = (table) => {
		const by = new Map();
		for (const r of rows.filter((x) => x.table === table)) {
			const k = `${r.edrpou}|${r.sign}`;
			const x = by.get(k) || by.set(k, { name: r.name, edrpou: r.edrpou, sign: r.sign, 4: D(0), 5: D(0), 6: D(0) }).get(k);
			x[4] = x[4].plus(r.money || 0);
			x[5] = x[5].plus(r.goods || 0);
			x[6] = x[6].plus(r.services || 0);
		}
		return [...by.values()].map((x) => ({ ...x, 7: x[4].plus(x[5]).plus(x[6]) }));
	};
	const profit = pos(int(profitPrev));
	const lim4 = int(profit.times("0.04"));
	const lim8 = int(profit.times("0.08"));
	const v = {};
	const all = {};
	for (const t of ["2", "3", "6", "7"]) {
		const list = parties(t);
		if (!list.length) continue;
		Object.assign(v, { [`T${t}RXXXXG1S`]: list.map((x) => x.name), [`T${t}RXXXXG2S`]: list.map((x) => x.edrpou), [`T${t}RXXXXG3S`]: list.map((x) => x.sign) });
		for (const c of [4, 5, 6, 7]) {
			v[`T${t}RXXXXG${c}`] = list.map((x) => (x[c].isZero() ? "" : x[c].toFixed(2)));
			v[`R0${t}1G${c}`] = int(list.reduce((s, x) => s.plus(x[c]), D(0))).toFixed(0);
		}
		all[t] = list;
	}
	const ri = {};
	const has = (t) => D(v[`R0${t}1G7`] || 0);
	if (profit.sign() > 0 && (all[2] || all[3])) Object.assign(v, { R011G3: profit.toFixed(0), R012G3: lim4.toFixed(0), R013G3: lim8.toFixed(0) });
	let share = D(0);
	if (all[2]) {
		const good = all[2].filter((x) => x.sign === "0036");
		if (good.length) for (const c of [4, 5, 6, 7]) v[`R022G${c}`] = int(good.reduce((s, x) => s.plus(x[c]), D(0))).toFixed(0);
		if (profit.sign() > 0 && good.length) {
			share = D(v.R022G7).div(profit, 8).times(100).round(2);
			v.R0221G7 = share.toFixed(2);
		}
		const high = share.gt(4);
		const over = pos(has("2").minus(high ? lim8 : lim4));
		if (over.sign() > 0) {
			v[high ? "R024G7" : "R023G7"] = over.toFixed(0);
			ri[high ? "4.1.25" : "3.1.9"] = over;
		}
	}
	if (all[3]) {
		const over = pos(has("3").minus(lim8));
		if (over.sign() > 0) {
			v.R032G7 = over.toFixed(0);
			ri["3.1.13"] = over;
		}
	}
	return { ri, values: nz(v), any: Object.keys(all).length > 0, sums: { profit: profit.toFixed(2), limit4: lim4.toFixed(2), limit8: lim8.toFixed(2), given: has("2").toFixed(2), charity_share: share.toString(), sport: has("3").toFixed(2) } };
}
const dmy = (s) => (s ? `${s.slice(8, 10)}${s.slice(5, 7)}${s.slice(0, 4)}` : "");
/** Додаток ТЦ: таблиця 1 — рядки 3.1.3, 3.1.4; таблиця 2 — коригування для додатка ЦП */
function tpOf(rows) {
	const values = {};
	const sums = {};
	for (const t of ["1", "2"]) {
		const list = rows.filter((r) => r.table === t);
		if (!list.length) continue;
		const col = (g, f) => (values[`T${t}RXXXXG${g}`] = list.map(f));
		const only = (side, k) => (r) => (r.side === side ? r[k] || "" : "");
		for (const [g, k] of [["1S", "name"], ["2S", "code"], ["3S", "country_name"], ["4S", "country_code"], ["6S", "contract"], ["7S", "op_type"], ["8S", "subject"], ["9S", "subject_type"], ["14S", "annex_no"], ["15", "op_no"]]) col(g, (r) => r[k] || "");
		col("10S", (r) => r.uktzed || "0");
		col("11S", (r) => r.service_code || "0");
		for (const [g, k] of [["5D", "contract_date"], ["12D", "date_start"], ["13D", "date_end"]]) col(g, (r) => dmy(r[k]));
		for (const [side, a, b] of [["sale", "16", "17"], ["buy", "18", "19"]]) {
			col(a, only(side, "range"));
			col(b, only(side, "amount"));
			for (const [n, k] of [["1", "price"], ["2", "qty"], ["3S", "unit"]]) col(`${b}${n}`, only(side, k));
			sums[`${t}${side}`] = int(sumOf(list.filter((r) => r.side === side), "amount"));
			values[`R0${t}G${b}`] = sums[`${t}${side}`].toFixed(0);
		}
	}
	const z = (k) => sums[k] || D(0);
	return { ri: { "3.1.3": z("1sale"), "3.1.4": z("1buy") }, sale: z("2sale"), buy: z("2buy"), values: nz(values), any: rows.length > 0 };
}
/** Додаток ЦП; prev — { loss, revaluation } минулого року, додатні числа */
function securitiesOf(rows, tp, prev) {
	const v = {};
	const of = (op) => rows.filter((r) => r.op === op);
	const side = (n, op, adj, tc) => {
		let total = D(0);
		const own = of(op);
		for (const s of SECURITIES) {
			const inner = SECURITIES.filter((x) => x.parent === s.code).map((x) => x.code);
			const x = int(sumOf(own.filter((r) => r.security === s.code || inner.includes(r.security)), "amount"));
			v[`R0${n}${s.field}G3`] = x.toFixed(0);
			if (!s.parent) total = total.plus(x);
		}
		v[`R0${n}12G3`] = (n === 2 ? tc.neg() : tc).toFixed(0);
		v[`R0${n}13G3`] = int(sumOf(of(adj), "amount")).toFixed(0);
		total = total.plus(v[`R0${n}12G3`]).plus(v[`R0${n}13G3`]);
		v[`R0${n}G3`] = total.toFixed(0);
		return total;
	};
	const income = side(1, "income", "income_adj", tp.sale);
	const cost = side(2, "cost", "cost_adj", tp.buy);
	const loss = int(prev.loss);
	const old = int(prev.revaluation);
	const [up, down] = [int(sumOf(of("up"), "amount")), int(sumOf(of("down"), "amount"))];
	const reval = up.minus(down);
	const result = income.minus(cost).minus(loss).minus(old);
	Object.assign(v, { R03G3: loss.toFixed(0), R0413G3: reval.toFixed(0), R04131G3: up.toFixed(0), R04132G3: down.toFixed(0), R04G3: old.toFixed(0), R0414G3: result.toFixed(0) });
	const any = rows.length > 0 || !loss.isZero() || !old.isZero() || !tp.sale.isZero() || !tp.buy.isZero();
	return { ri: { "4.1.3": pos(reval.neg()), "4.1.4": pos(result) }, values: nz(v), any, sums: { income: income.toFixed(2), cost: cost.toFixed(2), loss: loss.toFixed(2), revaluation_prev: old.toFixed(2), revaluation: reval.toFixed(2), result: result.toFixed(2) } };
}
/** Показники минулого року: з поданої річної декларації, інакше — введені */
async function previous(idOrg, year, typed) {
	const f = await require("./profit").filedProfit(idOrg, year - 1);
	if (!f) return { source: "manual", profit: typed.profit || "0", loss: typed.loss || "0", revaluation: typed.revaluation || "0" };
	const d = typeof f === "string" ? JSON.parse(f) : f;
	const cell = (c) => ((d.rows || []).find((r) => r.code === c) || { cols: [{ value: "0" }] }).cols[0].value || "0";
	const cp = (d.marks || {}).cp;
	const neg = (k) => (cp && D(cp[k] || 0).sign() < 0 ? D(cp[k]).neg().toFixed(0) : cp ? "0" : typed[k === "R0414G3" ? "loss" : "revaluation"] || "0");
	return { source: "report", has_cp: !!cp, profit: pos(D(cell("R004G3")).minus(cell("R005G3"))).toFixed(0), loss: neg("R0414G3"), revaluation: neg("R0413G3") };
}
/** Дані за період з 1 січня: { charity, tp, securities, prev, ri: { рядок РІ: сума } } */
async function forPeriod(idOrg, p) {
	const rows = await entries(idOrg, `${p.year}-01-01`, p.to);
	const prev = await previous(idOrg, p.year, rows.find((r) => r.kind === "prev") || {});
	const of = (k) => rows.filter((r) => r.kind === k);
	const charity = charityOf(of("charity"), prev.profit);
	const tp = tpOf(of("tp"));
	const securities = securitiesOf(of("securities"), tp, prev);
	const ri = Object.fromEntries(Object.entries({ ...charity.ri, ...tp.ri, ...(securities.any ? securities.ri : {}) }).filter(([, v]) => v.sign() > 0));
	return { charity, tp, securities, prev, ri };
}
const view = (x) => ({ prev: x.prev, charity: x.charity.sums, securities: x.securities.sums, ri: Object.fromEntries(Object.entries(x.ri).map(([k, v]) => [k, v.toFixed(2)])) });

module.exports = { KINDS, SECURITIES, FORMS, ensure, list, save, savePrev, remove, forPeriod, _test: { charityOf, tpOf, securitiesOf, valuesOf } };
