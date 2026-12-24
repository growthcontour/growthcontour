"use strict";

/**
 * Інші податки і збори: реєстр об'єктів, обсяги, розрахунок року, нарахування з проводками, строки для календаря.
 *   Види, поля й періоди — data/other-taxes.json; ставки вводить користувач (місцеві ради, статті 243–246, 252–255 ПКУ).
 *   Умови об'єкта (ставка, оцінка, пільга) — версії з датою; для місяця діє остання версія, що почалася не пізніше його кінця.
 * Розрахунок:
 *   земля — оцінка × ставка / 12 за місяць, мінус пільга; оренда державної і комунальної землі — за неповний місяць пропорційно дням;
 *   нерухомість — площа × частка × ставка × мінімальна зарплата на 1 січня; великі квартири й будинки — плюс UA_PROPERTY_LARGE за об'єкт або його частку;
 *   транспорт — UA_TRANSPORT_TAX за рік; місяць набуття права враховується, місяць припинення — ні (ст. 266, 267, п. 286.5);
 *   екологічний, рента, акциз — обсяг × ставка × коефіцієнт; вода понад річний ліміт — у п'ятикратному розмірі (ст. 255);
 *   туристичний збір і паркування — доби або площа × дні × відсоток мінімальної зарплати на 1 січня.
 * Нарахування — одна сума на вид, групу витрат і період: документ other_tax. Після зміни даних різницю видно, сума оновлюється вручну.
 *   <prefix>modules_accountingua_tax_objects, _tax_volumes, _tax_accruals
 */
const money = require("../../../helpers/money");
const { pool, P, httpErr, isDate, ymd, pad, monthEnd, monthDay, addDays } = require("./db");
const KINDS = require("../data/other-taxes.json").kinds.map((k) => ({ ...k, ...Object.fromEntries(["fields", "terms", "volumes"].map((g) => [g, (k[g] || []).map((s) => ({ k: s.split(":")[0], type: s.split(":")[1][0], req: s.endsWith("!") }))])) }));
const COSTS = ["admin", "sales", "overhead", "production", "other", "revenue"];

const { D } = money;
const TO = `\`${P}modules_accountingua_tax_objects\``;
const TV = `\`${P}modules_accountingua_tax_volumes\``;
const TA = `\`${P}modules_accountingua_tax_accruals\``;
const SOURCE = "ua_other_tax";
const str = (v, n) => String(v === null || v === undefined ? "" : v).trim().slice(0, n);
const json = (v, d) => (typeof v === "string" ? JSON.parse(v) : v || d);
const kindOf = (code) => {
	const k = KINDS.find((x) => x.kind === code);
	if (!k) throw httpErr(400, "modules.accountingUA.e.tax_kind");
	return k;
};

let ready = null;
function ensure() {
	if (!ready)
		ready = (async () => {
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TO} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  kind VARCHAR(16) NOT NULL,
			  name VARCHAR(255) NOT NULL,
			  date_from DATE NOT NULL COMMENT 'Набуття права, початок діяльності',
			  date_to DATE NULL COMMENT 'Припинення права',
			  period VARCHAR(8) NOT NULL COMMENT 'month, quarter',
			  cost VARCHAR(16) NOT NULL,
			  data JSON NOT NULL COMMENT 'Сталі ознаки об''єкта',
			  terms JSON NOT NULL COMMENT 'Умови з датами: [{ from, rate, … }]',
			  note VARCHAR(500) NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_org (id_organization, kind)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: об''єкти інших податків'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TV} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_object INT UNSIGNED NOT NULL,
			  period VARCHAR(7) NOT NULL COMMENT 'YYYY-MM або YYYY-Qn',
			  data JSON NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_object_period (id_object, period)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: обсяги інших податків'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TA} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  kind VARCHAR(16) NOT NULL,
			  cost VARCHAR(16) NOT NULL,
			  period VARCHAR(7) NOT NULL,
			  date DATE NOT NULL COMMENT 'Останній день періоду',
			  amount DECIMAL(18,2) NOT NULL,
			  calc JSON NULL COMMENT 'Суми за об''єктами',
			  id_user INT UNSIGNED NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_period (id_organization, kind, cost, period),
			  KEY idx_date (date)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: нарахування інших податків'`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}

/* ═══ Періоди ═══ */
const periodsOf = (type, y) => (type === "month" ? Array.from({ length: 12 }, (_, i) => `${y}-${pad(i + 1)}`) : [1, 2, 3, 4].map((q) => `${y}-Q${q}`));
/** Місяці періоду: ["YYYY-MM"] */
function monthsOf(period) {
	const [y, m] = period.split("-");
	if (m[0] !== "Q") return [period];
	const q = Number(m[1]);
	return [2, 1, 0].map((i) => `${y}-${pad(q * 3 - i)}`);
}
const endOf = (period) => monthEnd(`${monthsOf(period).pop()}-01`);
const dayNo = (s) => Number(s.slice(8, 10));
/** Частка місяця у володінні. Без byDays: місяць набуття — повний, місяць припинення не враховується */
function monthShare(o, month, byDays) {
	const from = `${month}-01`;
	const to = monthEnd(from);
	if (o.date_from > to || (o.date_to && o.date_to < from)) return D(0);
	if (!byDays) return D(o.date_to && o.date_to <= to ? 0 : 1);
	const a = o.date_from > from ? dayNo(o.date_from) : 1;
	const b = o.date_to && o.date_to < to ? dayNo(o.date_to) : dayNo(to);
	return D(b - a + 1).div(dayNo(to), 8);
}
/** Умови, чинні в місяці */
const termsAt = (o, month) => {
	const end = monthEnd(`${month}-01`);
	const ok = o.terms.filter((t) => t.from <= end);
	return ok[ok.length - 1] || o.terms[0] || {};
};

/* ═══ Розрахунок ═══ */
const pct = (v, d = 100) => D(v === undefined || v === "" ? d : v);
const after = (sum, t) => sum.times(D(100).minus(pct(t.privilege, 0))).div(100, 8);
/** Річна сума об'єкта за чинними умовами: { full, due } — до і після пільги */
function yearly(o, t, r) {
	let full;
	if (o.kind === "land" || o.kind === "land_rent") full = D(t.ngo || 0).times(t.rate || 0).div(100, 8);
	else if (o.kind === "transport") full = D(r.transport);
	else full = D(o.data.area || 0).times(pct(o.data.share)).div(100, 8).times(t.rate || 0).div(100, 8).times(r.wage).plus(o.data.large ? r.large : 0);
	return { full, due: after(full, t) };
}
/** Сума за обсягом періоду; used — обсяг води з початку року до цього періоду */
function byVolume(o, t, v, r, used) {
	const q = D(v.qty || 0);
	const k = pct(t.coefficient, 1);
	if (o.kind === "tourist") return q.times(t.rate || 0).plus(D(v.qty_in || 0).times(t.rate_in || 0)).times(r.wage).div(100, 8);
	if (o.kind === "parking") return D(o.data.area || 0).times(q).times(t.rate || 0).times(r.wage).div(100, 8);
	if (o.kind === "excise_retail") return D(v.amount || 0).times(t.rate || 0).div(100, 8);
	if (o.kind === "other") return D(v.amount || 0);
	if (o.kind === "water" && t.limit) {
		const over = money.min(money.max(used.plus(q).minus(t.limit), D(0)), q);
		return q.minus(over).plus(over.times(5)).times(t.tariff || 0).times(k);
	}
	return q.times(t.tariff || 0).times(k);
}
/** Розрахунок об'єкта за рік: { annual, privilege, due, periods: { період: сума } } */
function calcObject(o, volumes, year, rates) {
	const k = kindOf(o.kind);
	const out = { annual: D(0), privilege: D(0), due: D(0), months: D(0), periods: {} };
	let used = D(0);
	if (k.basis === "none") return out;
	for (const p of periodsOf(o.period, year)) {
		let sum = D(0);
		if (k.basis === "object")
			for (const m of monthsOf(p)) {
				const share = monthShare(o, m, o.kind === "land_rent");
				if (share.isZero()) continue;
				const y = yearly(o, termsAt(o, m), rates);
				out.months = out.months.plus(share);
				out.annual = out.annual.plus(y.full.times(share).div(12, 8));
				sum = sum.plus(y.due.times(share).div(12, 8));
			}
		else {
			const v = volumes[p];
			if (v) sum = byVolume(o, termsAt(o, monthsOf(p).pop()), v, rates, used);
			used = used.plus(v ? D(v.qty || 0) : 0);
			out.annual = out.annual.plus(sum);
		}
		sum = sum.round(2);
		out.due = out.due.plus(sum);
		out.periods[p] = sum.toFixed(2);
	}
	out.annual = out.annual.round(2);
	out.privilege = money.max(out.annual.minus(out.due), D(0));
	return out;
}
/** Перевищення граничної ставки місцевих податків: коди полів */
const overMax = (o) => Object.entries(kindOf(o.kind).max || {}).filter(([f, m]) => o.terms.some((t) => t[f] && D(t[f]).gt(m))).map(([f]) => f);

async function ratesOf(year) {
	const pv = require("./income").pv;
	const d = `${year}-01-01`;
	const [wage, transport, large] = await Promise.all(["UA_MIN_WAGE", "UA_TRANSPORT_TAX", "UA_PROPERTY_LARGE"].map((c) => pv(c, d)));
	return { wage: wage || D(0), transport: transport || D(0), large: large || D(0) };
}
const shape = (x) => ({ id: Number(x.id), kind: x.kind, name: x.name, date_from: ymd(x.date_from), date_to: x.date_to ? ymd(x.date_to) : null, period: x.period, cost: x.cost, data: json(x.data, {}), terms: json(x.terms, []), note: x.note || "" });
async function objects(idOrg) {
	await ensure();
	const [r] = await pool.query(`SELECT * FROM ${TO} WHERE id_organization = ? ORDER BY kind, name, id`, [idOrg]);
	return r.map(shape);
}
/** Об'єкти з обсягами й розрахунком року */
async function computed(idOrg, year) {
	const list = (await objects(idOrg)).filter((o) => o.date_from <= `${year}-12-31` && (!o.date_to || o.date_to >= `${year}-01-01`));
	if (!list.length) return [];
	const [vol] = await pool.query(`SELECT id_object, period, data FROM ${TV} WHERE id_object IN (?) AND period LIKE ?`, [list.map((o) => o.id), `${year}-%`]);
	const by = new Map();
	for (const v of vol) (by.get(Number(v.id_object)) || by.set(Number(v.id_object), {}).get(Number(v.id_object)))[v.period] = json(v.data, {});
	const rates = await ratesOf(year);
	return list.map((o) => {
		const volumes = by.get(o.id) || {};
		const c = calcObject(o, volumes, year, rates);
		return { ...o, volumes, over: overMax(o), calc: { annual: c.annual.toFixed(2), privilege: c.privilege.toFixed(2), due: c.due.toFixed(2), months: c.months.round(2).toString(), periods: c.periods } };
	});
}
/** Суми за видом, групою витрат і періодом: Map("вид|група|період" → { amount, items }) */
function totals(list) {
	const out = new Map();
	for (const o of list)
		for (const [p, v] of Object.entries(o.calc.periods)) {
			if (D(v).isZero()) continue;
			const key = `${o.kind}|${o.cost}|${p}`;
			const x = out.get(key) || out.set(key, { kind: o.kind, cost: o.cost, period: p, amount: D(0), items: [] }).get(key);
			x.amount = x.amount.plus(v);
			x.items.push({ id: o.id, name: o.name, amount: v });
		}
	return out;
}
async function accruals(idOrg, year) {
	const [r] = await pool.query(`SELECT * FROM ${TA} WHERE id_organization = ? AND period LIKE ? ORDER BY period, kind, cost`, [idOrg, `${year}-%`]);
	return r.map((x) => ({ id: Number(x.id), kind: x.kind, cost: x.cost, period: x.period, date: ymd(x.date), amount: D(x.amount).toFixed(2) }));
}
/** Реєстр року і нарахування: calc — розраховано, amount — проведено (null — ні) */
async function list(org, year) {
	const y = Number(year);
	const own = await computed(org.id, y);
	const rows = new Map([...totals(own)].map(([k, x]) => [k, { kind: x.kind, cost: x.cost, period: x.period, date: endOf(x.period), calc: x.amount.toFixed(2), amount: null, id: null }]));
	for (const a of await accruals(org.id, y)) {
		const k = `${a.kind}|${a.cost}|${a.period}`;
		rows.set(k, { ...(rows.get(k) || { kind: a.kind, cost: a.cost, period: a.period, date: a.date, calc: "0.00" }), amount: a.amount, id: a.id });
	}
	const all = await objects(org.id);
	const ids = new Set(own.map((o) => o.id));
	return { objects: [...own, ...all.filter((o) => !ids.has(o.id)).map((o) => ({ ...o, ended: true, volumes: {}, over: [], calc: null }))], accruals: [...rows.values()].sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind)) };
}

/** Періоди з кінцем date, де проведена сума не дорівнює розрахованій */
async function pending(idOrg, date) {
	return (await list({ id: Number(idOrg) }, date.slice(0, 4))).accruals.filter((x) => x.date === date && !D(x.calc).minus(x.amount || 0).isZero());
}

/* ═══ Зміни ═══ */
/** Значення полів за описом виду */
function valuesOf(fields, b) {
	const out = {};
	for (const f of fields) {
		if (f.type === "b") {
			if (b[f.k]) out[f.k] = true;
			continue;
		}
		const s = str(b[f.k], 500);
		if (!s) {
			if (f.req) throw httpErr(400, "modules.accountingUA.e.tax_field", { field: f.k });
			continue;
		}
		if (f.type === "t") {
			out[f.k] = s;
			continue;
		}
		const n = s.replace(/\s/g, "").replace(",", ".");
		if (!money.isNumeric(n) || D(n).sign() < 0 || (f.type === "p" && ["share", "privilege"].includes(f.k) && D(n).gt(100))) throw httpErr(400, "modules.accountingUA.e.amount");
		out[f.k] = D(n).toString();
	}
	return out;
}
async function objectOf(idOrg, id) {
	const [[x]] = await pool.query(`SELECT * FROM ${TO} WHERE id = ? AND id_organization = ?`, [Number(id) || 0, idOrg]);
	if (!x) throw httpErr(404, "modules.accountingUA.e.not_found");
	return shape(x);
}
async function saveObject(org, b, year) {
	await ensure();
	const old = b.id ? await objectOf(org.id, b.id) : null;
	const k = kindOf(old ? old.kind : b.kind);
	const name = str(b.name, 255);
	if (!name) throw httpErr(400, "modules.accountingUA.e.tax_name");
	if (!isDate(b.date_from) || (b.date_to && (!isDate(b.date_to) || b.date_to < b.date_from))) throw httpErr(400, "modules.accountingUA.e.date");
	const data = valuesOf(k.fields, b);
	if (data.arable && D(data.arable).gt(data.area)) throw httpErr(400, "modules.accountingUA.e.tax_arable");
	const terms = old ? [...old.terms] : [];
	if (k.terms.length) {
		const from = b.terms_from || b.date_from;
		if (!isDate(from)) throw httpErr(400, "modules.accountingUA.e.date");
		const t = { from, ...valuesOf(k.terms, b) };
		const i = terms.findIndex((x) => x.from === from);
		if (i >= 0) terms[i] = t;
		else terms.push(t);
		terms.sort((a, c) => a.from.localeCompare(c.from));
	}
	const period = k.period === "choice" ? (b.period === "month" ? "month" : "quarter") : k.period || "quarter";
	if (old && old.period !== period && (await pool.query(`SELECT COUNT(*) AS n FROM ${TV} WHERE id_object = ?`, [old.id]))[0][0].n > 0) throw httpErr(409, "modules.accountingUA.e.tax_used");
	const row = { name, date_from: b.date_from, date_to: b.date_to || null, period, cost: COSTS.includes(b.cost) ? b.cost : k.cost || "admin", data: JSON.stringify(data), terms: JSON.stringify(terms), note: str(b.note, 500) || null };
	if (old) await pool.query(`UPDATE ${TO} SET ?, date_edit = NOW() WHERE id = ?`, [row, old.id]);
	else await pool.query(`INSERT INTO ${TO} SET ?, date_add = NOW(), date_edit = NOW()`, [{ id_organization: org.id, kind: k.kind, ...row }]);
	return list(org, year);
}
/** Вилучити версію умов, крім першої */
async function removeTerms(org, b, year) {
	await ensure();
	const o = await objectOf(org.id, b.id);
	const terms = o.terms.filter((t) => t.from !== b.from);
	if (!terms.length) throw httpErr(409, "modules.accountingUA.e.tax_terms");
	await pool.query(`UPDATE ${TO} SET terms = ?, date_edit = NOW() WHERE id = ?`, [JSON.stringify(terms), o.id]);
	return list(org, year);
}
async function removeObject(org, id, year) {
	await ensure();
	const o = await objectOf(org.id, id);
	const [rows] = await pool.query(`SELECT calc FROM ${TA} WHERE id_organization = ? AND kind = ?`, [org.id, o.kind]);
	if (rows.some((r) => json(r.calc, []).some((x) => x.id === o.id))) throw httpErr(409, "modules.accountingUA.e.tax_used");
	await pool.query(`DELETE FROM ${TV} WHERE id_object = ?`, [o.id]);
	await pool.query(`DELETE FROM ${TO} WHERE id = ?`, [o.id]);
	return list(org, year);
}
/** Обсяги року об'єкта: { період: { qty, … } }; порожній період вилучається */
async function saveVolumes(org, b, year) {
	await ensure();
	const o = await objectOf(org.id, b.id);
	const k = kindOf(o.kind);
	if (k.basis !== "volume") throw httpErr(400, "modules.accountingUA.e.tax_kind");
	const src = b.volumes && typeof b.volumes === "object" ? b.volumes : {};
	const rows = [];
	for (const p of periodsOf(o.period, Number(year))) {
		const v = src[p] || {};
		const filled = k.volumes.some((f) => str(v[f.k], 40) !== "");
		rows.push([p, filled ? valuesOf(k.volumes, v) : null]);
	}
	for (const [p, v] of rows) {
		if (v) await pool.query(`INSERT INTO ${TV} (id_object, period, data, date_edit) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE data = VALUES(data), date_edit = NOW()`, [o.id, p, JSON.stringify(v)]);
		else await pool.query(`DELETE FROM ${TV} WHERE id_object = ? AND period = ?`, [o.id, p]);
	}
	return list(org, year);
}
const enqueue = (id) => require("../../../controllers/accounting/posting").enqueue(null, SOURCE, Number(id));
/** Нарахувати або оновити суму періоду: rows — [{ kind, cost, period }] */
async function accrue(req, org, b, year) {
	await ensure();
	const have = totals(await computed(org.id, Number(year)));
	const wanted = (Array.isArray(b.rows) ? b.rows : []).map((r) => `${r.kind}|${r.cost}|${r.period}`);
	if (!wanted.length) throw httpErr(400, "modules.accountingUA.e.tax_nothing");
	const periods = require("../../../controllers/accounting/periods");
	const now = ymd(new Date());
	const todo = [];
	for (const k of new Set(wanted)) {
		const [kind, cost, period] = k.split("|");
		if (!kindOf(kind) || !COSTS.includes(cost) || !/^\d{4}-(Q[1-4]|0[1-9]|1[0-2])$/.test(period) || period.slice(0, 4) !== String(year)) throw httpErr(400, "modules.accountingUA.e.date");
		const date = endOf(period);
		if (`${date.slice(0, 7)}-01` > now) throw httpErr(400, "modules.accountingUA.e.tax_future");
		await periods.assertOpen(req, org.id, date);
		todo.push({ kind, cost, period, date, x: have.get(k) });
	}
	const user = require("../../../controllers/hr/db").userId(req);
	for (const t of todo) {
		const [[old]] = await pool.query(`SELECT id FROM ${TA} WHERE id_organization = ? AND kind = ? AND cost = ? AND period = ?`, [org.id, t.kind, t.cost, t.period]);
		let id = old ? Number(old.id) : 0;
		if (!t.x) {
			if (!id) continue;
			await pool.query(`DELETE FROM ${TA} WHERE id = ?`, [id]);
		} else {
			const row = { date: t.date, amount: t.x.amount.toFixed(2), calc: JSON.stringify(t.x.items), id_user: user };
			if (id) await pool.query(`UPDATE ${TA} SET ?, date_edit = NOW() WHERE id = ?`, [row, id]);
			else id = Number((await pool.query(`INSERT INTO ${TA} SET ?, date_edit = NOW()`, [{ id_organization: org.id, kind: t.kind, cost: t.cost, period: t.period, ...row }]))[0].insertId);
		}
		await enqueue(id);
	}
	return list(org, year);
}
async function cancel(req, org, id, year) {
	await ensure();
	const [[x]] = await pool.query(`SELECT id, date FROM ${TA} WHERE id = ? AND id_organization = ?`, [Number(id) || 0, org.id]);
	if (!x) throw httpErr(404, "modules.accountingUA.e.not_found");
	await require("../../../controllers/accounting/periods").assertOpen(req, org.id, ymd(x.date));
	await pool.query(`DELETE FROM ${TA} WHERE id = ?`, [x.id]);
	await enqueue(x.id);
	return list(org, year);
}

/* ═══ Календар ═══ */
/** Строки сплати й подання для періоду: ст. 49, 57, 222, 257, 266, 267, 268, 268-1, 287 ПКУ */
function deadlines(kind, period) {
	const end = endOf(period);
	if (kind === "land" || kind === "land_rent") return { pay: addDays(end, 30) };
	if (["property_res", "property_nonres", "transport"].includes(kind)) return { pay: monthDay(`${end.slice(0, 7)}-01`, 1, 29) };
	if (period.includes("Q")) return { report: addDays(end, 40), pay: addDays(end, 50) };
	const start = `${end.slice(0, 7)}-01`;
	return { report: monthDay(start, 1, 20), pay: monthDay(start, 1, 30) };
}
/** Нові об'єкти серед року: земля — 20 число наступного місяця, нерухомість — 30 днів, транспорт — місяць */
function newObject(o) {
	if (o.kind.startsWith("land")) return monthDay(`${o.date_from.slice(0, 7)}-01`, 1, 20);
	if (o.kind === "transport") return monthDay(`${o.date_from.slice(0, 7)}-01`, 1, dayNo(o.date_from));
	return addDays(o.date_from, 30);
}
/** Обов'язки зі строком у році: суми періодів цього року і кінця попереднього */
async function calendar(idOrg, year) {
	const { workday } = require("./fop");
	const out = [];
	const url = "/modules/accountingUA/other-taxes/";
	const push = (code, kind, period, date, x = {}) => {
		if (date.slice(0, 4) !== String(year)) return;
		const w = workday(date);
		out.push({ code, kind: x.pay ? "pay" : "report", tax: "other", period, date: w, date_original: w !== date ? date : null, amount: x.amount || null, final: !!x.final, status: "planned", url, qty: null, title: `modules.accountingUA.ot.k.${kind}` });
	};
	for (const y of [year - 1, year]) {
		const own = await computed(idOrg, y);
		const booked = new Map();
		for (const a of await accruals(idOrg, y)) booked.set(`${a.kind}|${a.period}`, (booked.get(`${a.kind}|${a.period}`) || D(0)).plus(a.amount));
		const sums = new Map();
		for (const x of totals(own).values()) sums.set(`${x.kind}|${x.period}`, (sums.get(`${x.kind}|${x.period}`) || D(0)).plus(x.amount));
		for (const k of KINDS.filter((q) => q.basis !== "none")) {
			const mine = own.filter((o) => o.kind === k.kind);
			if (!mine.length) continue;
			if (k.report === "year") {
				if (mine.some((o) => o.date_from <= `${y}-01-01`)) push(`ot_${k.kind}_report`, k.kind, String(y), `${y}-02-20`);
				for (const o of mine) if (o.date_from > `${y}-01-01` && o.date_from.slice(0, 4) === String(y)) push(`ot_${k.kind}_new${o.id}`, k.kind, o.date_from.slice(0, 7), newObject(o));
			}
			const active = new Set(mine.flatMap((o) => periodsOf(o.period, y).filter((p) => o.date_from <= endOf(p) && (!o.date_to || o.date_to >= `${monthsOf(p)[0]}-01`))));
			for (const p of active) {
				const d = deadlines(k.kind, p);
				if (d.report) push(`ot_${k.kind}_report`, k.kind, p, d.report);
				const key = `${k.kind}|${p}`;
				const amount = booked.get(key) || sums.get(key);
				if (amount && amount.sign() > 0) push(`ot_${k.kind}_pay`, k.kind, p, d.pay, { pay: true, amount: amount.toFixed(2), final: booked.has(key) });
			}
		}
	}
	return out;
}

/* ═══ Проводки ═══ */
function registerProvider() {
	require("../../../controllers/accounting/posting").registerProvider(SOURCE, {
		docTypes: ["other_tax"],
		async load(id) {
			await ensure();
			const [[r]] = await pool.query(`SELECT * FROM ${TA} WHERE id = ?`, [Number(id)]);
			if (!r) return [];
			return [{ doc_type: "other_tax", ref: String(r.id), id_organization: Number(r.id_organization), date: ymd(r.date), date_doc: ymd(r.date), description: r.period, vars: { ot: { id: Number(r.id), kind: r.kind, cost: r.cost, amount: D(r.amount).toFixed(2) } } }];
		},
		async list(from, to, idOrg) {
			await ensure();
			const [rows] = await pool.query(`SELECT id FROM ${TA} WHERE date BETWEEN ? AND ?${idOrg ? " AND id_organization = ?" : ""}`, [from, to, ...(idOrg ? [idOrg] : [])]);
			return rows.map((r) => Number(r.id));
		},
	});
}

module.exports = { KINDS, COSTS, SOURCE, ensure, objects, list, pending, saveObject, removeTerms, removeObject, saveVolumes, accrue, cancel, calendar, monthShare, termsAt, registerProvider, _test: { calcObject, deadlines, overMax, totals, valuesOf } };
