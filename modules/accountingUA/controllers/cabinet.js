"use strict";

/**
 * Звірка з Електронним кабінетом платника за вивантаженими з нього файлами (CSV або XLSX):
 *   balance  — стан розрахунків з бюджетом: нараховано — проти поданих звітів, сплачено і сальдо — проти рахунків 641x книги;
 *   reports  — перелік поданої звітності: чи є звіт у системі й у Кабінеті, реєстраційний номер, стан;
 *   invoices — реєстр ПН / РК з ЄРПН: відсутні тут або там, інша сума ПДВ, інший стан.
 * Колонки визначаються за заголовками. Результат зберігається в журналі:
 *   <prefix>modules_accountingua_cabinet_syncs — вид, рік, файл, підсумок, розбіжності, хто й коли.
 */
const money = require("../../../helpers/money");
const { pool, P, T, httpErr, isDate, ymd, pad } = require("./db");
const { sumsOf } = require("./decl-sums");

const TS = `\`${P}modules_accountingua_cabinet_syncs\``;
const TR = `\`${P}modules_accountingua_reports\``;
const TF = `\`${P}modules_accountingua_submissions_files\``;
const TB = `\`${P}modules_accountingua_submissions\``;
const { D } = money;
const KINDS = ["balance", "reports", "invoices"];
const MAX_ROWS = 20000;
const MAX_DIFFS = 500;

let ready = null;
function ensure() {
	if (!ready)
		ready = (async () => {
			await require("./submissions").ensure();
			await require("./reports").ensure();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TS} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  kind VARCHAR(12) NOT NULL COMMENT 'balance, reports, invoices',
			  year SMALLINT UNSIGNED NOT NULL,
			  file_name VARCHAR(200) NOT NULL DEFAULT '',
			  total INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Рядків у файлі',
			  diffs INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Розбіжностей',
			  result JSON NOT NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_org (id_organization, year, kind)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: звірки з Кабінетом платника'`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}

/* ═══ Читання файлу ═══ */
function splitCsv(text) {
	const s = String(text || "").replace(/^\uFEFF/, "");
	const first = s.split(/\r?\n/).filter((l) => l.trim()).slice(0, 15).join("\n");
	const sep = [";", "\t", ","].map((x) => [x, first.split(x).length]).sort((a, b) => b[1] - a[1])[0][0];
	const rows = [];
	let row = [];
	let cur = "";
	let q = false;
	const end = () => {
		row.push(cur.trim());
		cur = "";
		if (row.some(Boolean)) rows.push(row);
		row = [];
	};
	for (let i = 0; i < s.length && rows.length < MAX_ROWS; i++) {
		const ch = s[i];
		if (ch === '"') {
			if (q && s[i + 1] === '"') (cur += '"'), i++;
			else q = !q;
		} else if (ch === sep && !q) (row.push(cur.trim()), (cur = ""));
		else if (ch === "\n" && !q) end();
		else if (ch !== "\r" || q) cur += ch;
	}
	if (cur || row.length) end();
	return rows;
}
const cell = (v) => {
	if (v === null || v === undefined) return "";
	if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
	if (typeof v === "object") return v.richText ? v.richText.map((x) => x.text).join("").trim() : cell(v.result !== undefined ? v.result : v.text);
	return String(v).trim();
};
/** Файл { name, content | b64 } → рядки клітинок */
async function table(f) {
	if (!f || !(f.content || f.b64)) throw httpErr(400, "modules.accountingUA.e.cabinet_format");
	if (!f.b64) return splitCsv(f.content);
	const ExcelJS = require("exceljs");
	const wb = new ExcelJS.Workbook();
	try {
		await wb.xlsx.load(Buffer.from(String(f.b64), "base64"));
	} catch (e) {
		throw httpErr(400, "modules.accountingUA.e.cabinet_format");
	}
	const rows = [];
	const ws = wb.worksheets[0];
	if (ws)
		ws.eachRow({ includeEmpty: false }, (r) => {
			if (rows.length < MAX_ROWS) rows.push((r.values || []).slice(1).map(cell));
		});
	return rows.map((r) => Array.from(r, (x) => x || ""));
}
/** Рядок заголовків: columns — { ключ: [ознака, виняток] }, need — обов'язкові ключі; повертає { at, col } або null */
function header(rows, columns, need) {
	for (let i = 0; i < Math.min(rows.length, 30); i++) {
		const h = rows[i].map((s) => s.toLowerCase());
		const col = {};
		for (const [k, [re, not]] of Object.entries(columns)) col[k] = h.findIndex((s, j) => re.test(s) && !(not && not.test(s)) && !Object.values(col).includes(j));
		if (need(col)) return { at: i, col };
	}
	return null;
}
const num = (s) => {
	const t = String(s || "").replace(/[\s\u00a0']/g, "").replace(",", ".");
	return money.isNumeric(t) ? D(t) : null;
};
const dateOf = (s) => {
	const m = /(\d{2})[./-](\d{2})[./-](\d{4})/.exec(s) || null;
	const v = m ? `${m[3]}-${m[2]}-${m[1]}` : String(s || "").slice(0, 10);
	return isDate(v) ? v : null;
};

/* ═══ Стан розрахунків ═══ */
const TAX_KEYS = [
	{ tax: "vat", re: /додан\S* вартіст|пдв/i },
	{ tax: "single", re: /єдин\S* податок/i },
	{ tax: "military", re: /військов\S* збір/i },
	{ tax: "profit", re: /прибуток/i },
	{ tax: "pit", re: /доход\S* фізичних|пдфо/i },
];
const ACCOUNT = { vat: "6412", profit: "6413", pit: "6413", single: "6414", military: "6415" };
/** Рядки стану розрахунків: [{ tax, name, accrued, paid, balance, signed }]; balance: плюс — переплата, якщо signed */
function parseBalance(rows) {
	const h = header(rows, { over: [/переплат/], debt: [/борг|недоїмк/], name: [/назв|платіж|податок|збір/, /код/], accrued: [/нарах/], paid: [/сплач|надійш/], balance: [/сальдо|залишок/] }, (c) => c.name >= 0 && (c.accrued >= 0 || c.paid >= 0));
	if (!h) return [];
	const { col } = h;
	const out = [];
	for (const v of rows.slice(h.at + 1)) {
		const name = v[col.name] || "";
		const k = TAX_KEYS.find((t) => t.re.test(name));
		if (!k) continue;
		const at = (c) => (c >= 0 ? num(v[c]) : null);
		const split = col.over >= 0 && col.debt >= 0;
		const single = col.balance >= 0 ? col.balance : col.over >= 0 ? col.over : col.debt;
		out.push({ tax: k.tax, name: name.slice(0, 200), accrued: at(col.accrued), paid: at(col.paid), balance: split ? (at(col.over) || D(0)).minus((at(col.debt) || D(0)).abs()) : at(single), signed: split });
	}
	return out;
}
/** Нараховано за поданими звітами року: { податок: сума } — останній звіт кожного періоду */
async function declared(idOrg, year) {
	const DEF = require("./reports").DEF;
	const [rows] = await pool.query(`SELECT id, code, n, data FROM ${TR} WHERE id_organization = ? AND year = ? AND status IN ('sent', 'accepted') ORDER BY id`, [idOrg, year]);
	const last = new Map();
	for (const r of rows) last.set(`${r.code}:${r.n}`, r);
	const ours = { vat: D(0), single: D(0), military: D(0), profit: D(0), pit: D(0) };
	for (const r of last.values()) {
		const data = typeof r.data === "string" ? JSON.parse(r.data || "{}") : r.data || {};
		const def = DEF.declarations.find((d) => d.code === r.code);
		if (!def || !def.tax) continue;
		const sums = sumsOf(r.code === "profit_q" ? "profit" : r.code, data);
		if (def.tax === "single" || def.tax === "pit") {
			ours[def.tax] = ours[def.tax].plus(sums[`${def.tax}_total`] || sums[def.tax] || 0);
			ours.military = ours.military.plus(sums.military_total || sums.military || 0);
		} else if (def.tax === "profit") ours.profit = ours.profit.plus(sums.profit || 0).plus(sums.dividends_due || 0).plus(sums.nonresident_due || 0);
		else for (const row of data.rows || []) if (row.pay) ours[def.tax] = ours[def.tax].plus(row.cols[0].value);
	}
	return ours;
}
/** Порівняння: ours — нараховано за звітами, ledger — Map(рахунок → { paid, closing }) або null */
function compareBalance(cab, ours, ledger) {
	const out = [];
	for (const tax of Object.keys(ours)) {
		const own = cab.filter((c) => c.tax === tax);
		if (!own.length && ours[tax].isZero()) continue;
		const sum = (k) => (own.some((c) => c[k]) ? own.reduce((s, c) => s.plus(c[k] || 0), D(0)) : null);
		const l = ledger ? ledger.get(ACCOUNT[tax]) || { paid: "0", closing: "0" } : null;
		const signed = own.every((c) => c.signed);
		const f = (v) => (v === null ? null : D(v).toFixed(2));
		// Сальдо книги: кредит рахунку — борг, тому переплата має протилежний знак
		const x = { accrued: [sum("accrued"), ours[tax]], paid: [sum("paid"), l && D(l.paid)], balance: [sum("balance"), l && D(l.closing).neg()] };
		const same = (k) => {
			const [a, b] = x[k];
			if (a === null || !b) return true;
			return (k === "balance" && !signed ? a.abs().minus(b.abs()) : a.minus(b)).abs().lte("0.01");
		};
		const bad = Object.keys(x).filter((k) => !same(k));
		out.push({ tax, names: [...new Set(own.map((c) => c.name))].slice(0, 5), ...Object.fromEntries(Object.entries(x).map(([k, [a, b]]) => [k, { cabinet: f(a), ours: b ? f(b) : null }])), bad });
	}
	return out;
}
async function balance(org, year, rows) {
	const cab = parseBalance(rows);
	if (!cab.length) throw httpErr(400, "modules.accountingUA.e.cabinet_format");
	const rep = await require("./ledger").taxesReport(org, year);
	const ledger = rep.ledger ? new Map(rep.rows.map((r) => [r.account, r])) : null;
	const out = compareBalance(cab, await declared(org.id, year), ledger);
	return { total: cab.length, diffs: out.filter((r) => r.bad.length).length, rows: out };
}

/* ═══ Подана звітність ═══ */
const FORM = /[JFS]\d{7}/i;
const statusOf = (s) => (/не\s*прийнят|відхил|відмов|помил/i.test(s) ? "rejected" : /прийнят|оброблен/i.test(s) ? "accepted" : /доставл|отриман|надісл|відправл/i.test(s) ? "sent" : "");
function parseReports(rows) {
	const h = header(rows, { reg: [/реєстр/], form: [/форм|код док|документ|назва/, /реєстр/], period: [/період/], date: [/дата|отрим|подан/], status: [/стан|статус|результат/] }, (c) => c.form >= 0 && (c.reg >= 0 || c.status >= 0));
	if (!h) return [];
	const { col } = h;
	const at = (v, k) => (col[k] >= 0 ? v[col[k]] || "" : "");
	return rows.slice(h.at + 1).filter((v) => at(v, "form") || at(v, "reg")).map((v) => ({ form: (FORM.exec(at(v, "form")) || FORM.exec(v.join(" ")) || [""])[0].toUpperCase(), name: at(v, "form").slice(0, 200), reg: at(v, "reg").replace(/\D/g, ""), period: at(v, "period").slice(0, 60), date: dateOf(at(v, "date")), status: statusOf(at(v, "status")) }));
}
/** Звіти системи: [{ id, code, year, n, status, reg, forms: [код форми] }]; кожен рядок Кабінету — для одного звіту */
function compareReports(cab, ours) {
	const left = new Set(ours);
	const out = [];
	let annexes = 0;
	const take = (fn) => {
		const x = [...left].find(fn);
		if (x) left.delete(x);
		return x;
	};
	// Спершу за реєстраційним номером, потім за кодом основної форми
	const pairs = cab.map((c) => [c, c.reg ? take((o) => o.reg === c.reg) : null]);
	for (const [c, byReg] of pairs) {
		const o = byReg || (c.form ? take((x) => x.forms[0] === c.form && (!x.reg || !c.reg)) : null);
		if (!o) {
			// Додаток до звіту, який уже знайдено, — не окремий звіт
			if (c.form && ours.some((x) => x.forms.slice(1).includes(c.form))) annexes++;
			else if (c.status !== "rejected") out.push({ kind: "missing", ...c });
			continue;
		}
		if (c.status && c.status !== o.status && !(c.status === "sent" && o.status === "accepted")) out.push({ kind: "status", ...c, id: o.id, code: o.code, year: o.year, n: o.n, ours: o.status });
		else if (c.reg && !o.reg) out.push({ kind: "number", ...c, id: o.id, code: o.code, year: o.year, n: o.n });
	}
	// Подані в межах дат файлу; без дат у файлі — усі
	const days = cab.map((c) => c.date).filter(Boolean).sort();
	const inside = (o) => !days.length || !o.sent || (o.sent >= days[0] && o.sent <= days[days.length - 1]);
	for (const o of left) if (["sent", "accepted"].includes(o.status) && inside(o)) out.push({ kind: "extra", id: o.id, code: o.code, year: o.year, n: o.n, ours: o.status, reg: o.reg });
	return { total: cab.length, annexes, rows: out };
}
async function reports(org, year, rows) {
	const cab = parseReports(rows);
	if (!cab.length) throw httpErr(400, "modules.accountingUA.e.cabinet_format");
	const [list] = await pool.query(`SELECT id, code, year, n, status, reg_number, file_name, date_sent FROM ${TR} WHERE id_organization = ? AND (year = ? OR YEAR(date_sent) = ?) ORDER BY id DESC`, [org.id, year, year]);
	const [files] = list.length ? await pool.query(`SELECT s.id_report, f.form FROM ${TF} f JOIN ${TB} s ON s.id = f.id_submission WHERE s.id_report IN (?) ORDER BY s.id DESC, f.num`, [list.map((r) => r.id)]) : [[]];
	const ours = list.map((r) => {
		const own = files.filter((f) => f.id_report === r.id).map((f) => f.form);
		const old = String(r.file_name || "").split(" ").map((n) => (FORM.exec(n.replace(/^\d{14}/, "")) || [""])[0]).filter(Boolean);
		return { id: Number(r.id), code: r.code, year: Number(r.year), n: Number(r.n), status: r.status, sent: ymd(r.date_sent), reg: String(r.reg_number || "").replace(/\D/g, ""), forms: own.length ? own : old };
	});
	const x = compareReports(cab, ours);
	return { ...x, diffs: x.rows.length };
}

/* ═══ Реєстр ПН / РК ═══ */
const invoiceStatus = (s) => (/зупин/i.test(s) ? "blocked" : /не\s*прийнят|відмов|відхил|скасов/i.test(s) ? "rejected" : /зареєстр|прийнят/i.test(s) ? "registered" : "");
const intOf = (s) => parseInt(String(s || "").trim(), 10) || 0;
function parseInvoices(rows) {
	const h = header(
		rows,
		{ reg: [/реєстрац\S*\s*(номер|№)|(номер|№)\s*реєстрац/], ipn: [/іпн|індивідуальн|податков\S*\s*номер/, /продавц.*назв/], vat: [/пдв/, /іпн|номер|без|база|обсяг/], date: [/дата/, /реєстрац|отрим|прийн/], number: [/номер|№/, /реєстрац|податков|іпн|філі|[зп]\/п/], kind: [/тип|вид/, /причин/], status: [/стан|статус/], party: [/назва|найменув|контрагент|покупець|продавець/] },
		(c) => c.number >= 0 && c.date >= 0 && c.vat >= 0
	);
	if (!h) return [];
	const { col } = h;
	const at = (v, k) => (col[k] >= 0 ? v[col[k]] || "" : "");
	return rows
		.slice(h.at + 1)
		.map((v) => ({ kind: /коригуван|рк/i.test(at(v, "kind")) ? "rk" : "pn", number: intOf(at(v, "number")), date: dateOf(at(v, "date")), ipn: at(v, "ipn").replace(/\D/g, ""), vat: num(at(v, "vat")), status: invoiceStatus(at(v, "status")), reg: at(v, "reg").replace(/\D/g, ""), party: at(v, "party").slice(0, 200) }))
		.filter((x) => x.number && x.date && x.vat);
}
/** ours — рядки накладних системи за той самий період */
function compareInvoices(cab, ours) {
	const key = (x) => `${x.kind}|${x.number}|${x.date}|${x.ipn}`;
	const have = new Map();
	for (const o of ours) have.set(key(o), o);
	const out = [];
	const seen = new Set();
	for (const c of cab) {
		// Файл без ІПН контрагента: накладна з цим номером і датою, якщо вона одна
		let o = have.get(key(c));
		if (!o && !c.ipn) {
			const same = ours.filter((x) => x.kind === c.kind && x.number === c.number && x.date === c.date);
			o = same.length === 1 ? same[0] : null;
		}
		const row = { ...c, vat: c.vat.toFixed(2) };
		if (!o) {
			if (c.status !== "rejected") out.push({ ...row, diff: "missing" });
			continue;
		}
		seen.add(o);
		if (D(o.vat).minus(c.vat).abs().gt("0.01")) out.push({ ...row, diff: "vat", id: o.id, ours: D(o.vat).toFixed(2) });
		else if (c.status && c.status !== o.status) out.push({ ...row, diff: "status", id: o.id, ours: o.status });
	}
	for (const o of ours) if (!seen.has(o) && ["registered", "blocked", "sent"].includes(o.status)) out.push({ kind: o.kind, number: o.number, date: o.date, ipn: o.ipn, party: o.party, vat: D(o.vat).toFixed(2), status: "", ours: o.status, id: o.id, diff: "extra" });
	return out;
}
async function invoices(org, rows, direction) {
	const cab = parseInvoices(rows);
	if (!cab.length) throw httpErr(400, "modules.accountingUA.e.cabinet_format");
	const dir = direction === "in" ? "in" : "out";
	const days = cab.map((x) => x.date).sort();
	const [list] = await pool.query(`SELECT id, kind, number, date, party_ipn, party_name, vat, status FROM ${T.vi} WHERE id_organization = ? AND direction = ? AND status <> 'cancelled' AND date BETWEEN ? AND ?`, [org.id, dir, days[0], days[days.length - 1]]);
	const out = compareInvoices(cab, list.map((x) => ({ id: Number(x.id), kind: x.kind, number: intOf(x.number), date: ymd(x.date), ipn: String(x.party_ipn || ""), party: x.party_name, vat: x.vat, status: x.status })));
	return { total: cab.length, diffs: out.length, direction: dir, from: days[0], to: days[days.length - 1], rows: out };
}

/* ═══ Звірка і журнал ═══ */
async function run(req, org, b) {
	await ensure();
	const year = parseInt(b.year, 10);
	if (!(year >= 2000 && year <= 2100)) throw httpErr(400, "modules.accountingUA.e.date");
	const kind = KINDS.includes(b.kind) ? b.kind : "balance";
	const rows = await table(b.file);
	const r = kind === "balance" ? await balance(org, year, rows) : kind === "reports" ? await reports(org, year, rows) : await invoices(org, rows, b.direction);
	const full = r.rows.length;
	r.rows = r.rows.slice(0, MAX_DIFFS);
	r.cut = full - r.rows.length;
	const uid = req && req.user ? Number(req.user.userId || req.user.id) || null : null;
	const [x] = await pool.query(`INSERT INTO ${TS} (id_organization, kind, year, file_name, total, diffs, result, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`, [org.id, kind, year, String((b.file || {}).name || "").slice(0, 200), r.total, r.diffs, JSON.stringify(r), uid]);
	return get(org.id, x.insertId);
}
const shape = (x) => ({ id: Number(x.id), kind: x.kind, year: Number(x.year), file_name: x.file_name, total: Number(x.total), diffs: Number(x.diffs), date: x.date_add ? String(x.date_add).replace(" ", "T").slice(0, 16) : null, user: x.user_name || "" });
async function get(idOrg, id) {
	await ensure();
	const [[x]] = await pool.query(`SELECT * FROM ${TS} WHERE id = ? AND id_organization = ?`, [Number(id), idOrg]);
	if (!x) throw httpErr(404, "modules.accountingUA.e.not_found");
	return { item: { ...shape(x), result: typeof x.result === "string" ? JSON.parse(x.result) : x.result } };
}
async function log(idOrg, year) {
	await ensure();
	const [rows] = await pool.query(
		`SELECT s.id, s.kind, s.year, s.file_name, s.total, s.diffs, s.date_add, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name FROM ${TS} s LEFT JOIN \`${P}users\` u ON u.id = s.id_user
		  WHERE s.id_organization = ? AND s.year = ? ORDER BY s.id DESC LIMIT 50`,
		[idOrg, parseInt(year, 10) || 0]
	);
	return { rows: rows.map(shape) };
}
async function remove(idOrg, id) {
	await ensure();
	await pool.query(`DELETE FROM ${TS} WHERE id = ? AND id_organization = ?`, [Number(id), idOrg]);
	return {};
}
/** Остання звірка кожного виду: Map(вид → { date, diffs }) */
async function latest(idOrg) {
	await ensure();
	const [rows] = await pool.query(`SELECT kind, date_add, diffs FROM ${TS} WHERE id IN (SELECT MAX(id) FROM ${TS} WHERE id_organization = ? GROUP BY kind)`, [idOrg]);
	return new Map(rows.map((r) => [r.kind, { date: ymd(r.date_add), diffs: Number(r.diffs) }]));
}

module.exports = { KINDS, run, get, log, remove, latest, _test: { splitCsv, table, parseBalance, compareBalance, parseReports, compareReports, parseInvoices, compareInvoices } };
