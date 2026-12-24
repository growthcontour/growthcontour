"use strict";

/**
 * Читання файлів перенесення даних з іншої облікової програми (Облік → Імпорт даних). Без бази даних.
 *
 *   read(buffer, name) → [{ name, rows: [{ c: [текст комірок], l: рівень групування }] }] — аркуші XLSX або один аркуш CSV / TXT.
 *   head(rows)         → номер рядка заголовків таблиці (0, якщо не знайдено).
 *   guess(headers, fields) → поле для кожної колонки за назвою (українською, російською, англійською).
 *   balances(rows, { pair, known }) → залишки з оборотно-сальдової відомості: { accounts, leaves, pairs }.
 *
 * Оборотно-сальдова відомість — таблиця з парами колонок "Дебет" і "Кредит" (початок, обороти, кінець). Рядки рахунків, субрахунків і
 * аналітики вкладені: рівень береться з групування Excel, відступу комірки або пробілів на початку. Залишком є лише найнижчий рівень,
 * тому підсумки рахунків і груп не подвоюються.
 */
const path = require("path");
const { inspectZip } = require("../../helpers/archive");
const { decode, num, date } = require("../finance/bank-parsers");
const money = require("../../helpers/money");

const { D } = money;
const MAX_ROWS = 50000;
const MAX_COLS = 60;
const MAX_CELL = 1000;
const HEAD_ROWS = 40;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const clean = (s) => String(s === undefined || s === null ? "" : s).replace(/[\u00a0\u202f]/g, " ").slice(0, MAX_CELL);

/* ═══ Файл → рядки ═══ */
const pad = (n) => String(n).padStart(2, "0");
/** Значення комірки: число — без форматування, дата — РРРР-ММ-ДД, формула — її результат */
function cellText(cell) {
	let v = cell.value;
	if (v && typeof v === "object" && !(v instanceof Date) && "result" in v) v = v.result;
	if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
	if (typeof v === "number") return D(v).round(6).toString();
	if (typeof v === "string") return clean(v);
	if (typeof v === "boolean") return v ? "1" : "0";
	return clean(cell.text);
}
/** Аркуш exceljs → рядки; нумерація збігається з файлом */
function sheetRows(ws) {
	const rows = [];
	ws.eachRow({ includeEmpty: true }, (r, n) => {
		if (n > MAX_ROWS) throw httpErr(400, "accimport.e.too_many_rows", { max: MAX_ROWS });
		const c = [];
		let indent = 0;
		for (let i = 1; i <= Math.min(r.cellCount, MAX_COLS); i++) {
			const cell = r.getCell(i);
			// Об'єднана комірка: значення лише в першій, інакше одна назва стоїть у кількох колонках
			const text = cell.isMerged && cell.master && cell.master.address !== cell.address ? "" : cellText(cell);
			if (!indent && text.trim()) indent = Number(cell.alignment && cell.alignment.indent) || (/^ */.exec(text)[0].length >> 1);
			c.push(text.trim());
		}
		while (c.length && !c[c.length - 1]) c.pop();
		rows[n - 1] = { c, l: Number(r.outlineLevel) || 0, i: indent };
	});
	for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = { c: [], l: 0, i: 0 };
	return levels(rows);
}
/** Рівень рядка: групування Excel; немає групування — відступ */
function levels(rows) {
	const grouped = rows.some((r) => r.l > 0);
	return rows.map((r) => ({ c: r.c, l: grouped ? r.l : r.i || 0 }));
}
/** CSV: відступи назв і порожні рядки зберігаються — від них залежать рівні й номери рядків */
function csvRows(text, delimiter) {
	const out = [];
	let row = [];
	let cell = "";
	let q = false;
	const push = () => (row.push(cell), (cell = ""));
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (q) {
			if (ch !== '"') cell += ch;
			else if (text[i + 1] === '"') (cell += '"'), i++;
			else q = false;
		} else if (ch === '"' && !cell.trim()) (q = true), (cell = "");
		else if (ch === delimiter) push();
		else if (ch === "\n") {
			push();
			out.push(row);
			row = [];
		} else if (ch !== "\r") cell += ch;
	}
	push();
	out.push(row);
	return out;
}
async function read(buffer, name) {
	const ext = path.extname(String(name || "")).toLowerCase();
	if (!buffer || !buffer.length) throw httpErr(400, "accimport.e.no_data");
	// Старий .xls — складений файл OLE незалежно від розширення
	if (ext === ".xls" || buffer.subarray(0, 4).toString("hex") === "d0cf11e0") throw httpErr(400, "accimport.e.xls");
	let sheets;
	if (ext === ".xlsx") {
		await inspectZip(buffer);
		const wb = new (require("exceljs").Workbook)();
		try {
			await wb.xlsx.load(buffer);
		} catch (e) {
			throw httpErr(400, "accimport.e.broken");
		}
		sheets = wb.worksheets.slice(0, 30).map((ws) => ({ name: String(ws.name || "").slice(0, 64), rows: sheetRows(ws) }));
	} else if ([".csv", ".txt"].includes(ext)) {
		const text = decode(buffer);
		const line = text.split(/\r?\n/).slice(0, HEAD_ROWS);
		const count = (d) => Math.max(...line.map((l) => l.split(d).length));
		const delimiter = [";", "\t", ",", "|"].sort((a, b) => count(b) - count(a))[0];
		const list = csvRows(text, delimiter);
		if (list.length > MAX_ROWS) throw httpErr(400, "accimport.e.too_many_rows", { max: MAX_ROWS });
		sheets = [{ name: "", rows: levels(list.map((r) => ({ c: r.slice(0, MAX_COLS).map((x) => clean(x).trim()), l: 0, i: /^ */.exec(clean(r.find((x) => String(x).trim()) || ""))[0].length >> 1 }))) }];
	} else throw httpErr(400, "accimport.e.ext");
	sheets = sheets.filter((s) => s.rows.some((r) => r.c.length));
	if (!sheets.length) throw httpErr(400, "accimport.e.no_data");
	return sheets;
}

/* ═══ Таблиця: заголовки і колонки ═══ */
/** Рядок заголовків: найбільше розпізнаних назв колонок серед перших рядків; без розпізнаних — перший найширший */
function head(rows, fields) {
	let best = { n: 0, score: 0, width: 0 };
	rows.slice(0, HEAD_ROWS).forEach((r, n) => {
		const width = r.c.filter(Boolean).length;
		const score = guess(r.c, fields).filter(Boolean).length;
		if (score > best.score || (score === best.score && width > best.width)) best = { n, score, width };
	});
	return best.n;
}
/** Поле для кожної колонки; fields — [[поле, вираз]], перший збіг виграє, поле не повторюється */
function guess(headers, fields) {
	const names = headers.map((h) => clean(h).replace(/\s+/g, " ").trim());
	const out = names.map(() => "");
	const used = new Set();
	// Спершу точніші вирази, незалежно від порядку колонок
	for (const [key, re] of fields) {
		if (used.has(key)) continue;
		const i = names.findIndex((h, j) => h && !out[j] && re.test(h));
		if (i >= 0) {
			out[i] = key;
			used.add(key);
		}
	}
	return out;
}
/** Рядки даних таблиці: { n: номер рядка у файлі, v: { поле: текст } }; рядок-група без жодної іншої колонки лишається */
function records(rows, header, mapping) {
	const out = [];
	for (let i = header + 1; i < rows.length; i++) {
		const v = {};
		mapping.forEach((k, j) => {
			const s = (rows[i].c[j] || "").trim();
			if (k && s) v[k] = s;
		});
		if (Object.keys(v).length) out.push({ n: i + 1, v });
	}
	return out;
}

/* ═══ Оборотно-сальдова відомість ═══ */
const DT = /^(дебет|дт|debit|débit|débito|debet|dt|dr|soll|debe|dare|winien|wn|借方|차변)\.?$/i;
const CT = /^(кредит|кт|credit|crédit|crédito|ct|cr|haben|haber|avere|ma|貸方|贷方|대변)\.?$/i;
const TOTAL = /^(разом|усього|всього|підсумок|итого|всего|total|totale|grand total|summe|gesamt|razem|totaal|合計|合计|합계)(\s|:|$)/i;
const CODE = /^([A-ZА-ЯІЇЄҐ]{0,3}\.?\d{1,4}(?:\.\d{1,4}){0,3})(?=$|\s*,|\s+[-–—]?\s*\D)/;
const ACCOUNT_IN_TITLE = /(?:рахунк\S*|сч[её]т\S*|account)\s*:?\s*(\d[\d.]*)/i;
// Показники відомості: сума обліку, кількість, валюта; решта — податковий облік і різниці, у залишки не йдуть
const MEASURES = [["amount", /^(бо|бу|облік|сума|amount)\.?$/i], ["qty", /^(кіл|кіль|кількість|кол|количество|qty)\.?(-?во)?\.?$/i], ["cur", /^(вал|валюта|currency)\.?$/i], ["skip", /^(по|ну|пр|вр|тр|тд|нд)\.?$/i]];
const measure = (s) => (MEASURES.find(([, re]) => re.test(String(s || "").trim())) || [""])[0];
const bare = (code) => String(code).replace(/\./g, "").toUpperCase();

/** Заголовок відомості: рядок з парами Дебет / Кредит */
function pairsOf(rows) {
	for (let n = 0; n < Math.min(rows.length, HEAD_ROWS); n++) {
		const c = rows[n].c;
		const dt = c.map((x, i) => (DT.test(x) ? i : -1)).filter((i) => i >= 0);
		const ct = c.map((x, i) => (CT.test(x) ? i : -1)).filter((i) => i >= 0);
		if (!dt.length || dt.length !== ct.length || !dt.every((d, i) => d < ct[i] && (i + 1 >= dt.length || ct[i] < dt[i + 1]))) continue;
		// Назва пари — над колонкою "Дебет": об'єднана комірка тримає текст у першій
		const above = (i) => {
			for (let k = n - 1; k >= Math.max(0, n - 3); k--) {
				const t = rows[k].c[i];
				if (t) return t;
			}
			return "";
		};
		return { row: n, pairs: dt.map((d, i) => ({ dt: d, ct: ct[i], name: above(d) })) };
	}
	return null;
}
/** Код рахунку на початку назви: "361", "361, Розрахунки", "36 Розрахунки" */
function codeOf(text) {
	const m = CODE.exec(String(text || "").trim());
	return m ? m[1] : "";
}
const isZero = (v) => !v || D(v).isZero();

/**
 * Залишки відомості. pair — номер пари колонок (без нього остання: залишок на кінець), known(код) — чи є такий рахунок у нашому плані.
 * leaves: { row, account, path: [назви аналітики], dt, ct, qty_dt, qty_ct, currency, cur_dt, cur_ct }; accounts: [{ code, name, dt, ct, n }]
 */
function balances(rows, { pair = null, known = () => false } = {}) {
	const h = pairsOf(rows);
	if (!h) throw httpErr(400, "accimport.e.no_balance_columns");
	const at = Number.isInteger(pair) && h.pairs[pair] ? pair : h.pairs.length - 1;
	const col = h.pairs[at];
	const first = h.pairs[0].dt;
	const body = rows.slice(h.row + 1);
	// Колонка показників: БО / Кіл. / Вал.
	const hits = Array.from({ length: first }, (_, i) => body.filter((r) => measure(r.c[i])).length);
	const m = hits.length && Math.max(...hits) > 0 ? hits.indexOf(Math.max(...hits)) : -1;
	const leveled = body.some((r) => r.l > 0);
	const title = rows.slice(0, h.row).map((r) => ACCOUNT_IN_TITLE.exec(r.c.join(" "))).find(Boolean);

	const nodes = [];
	let last = null;
	body.forEach((r, i) => {
		const texts = r.c.slice(0, first).map((x, j) => (j === m ? "" : (x || "").trim()));
		const label = texts.filter(Boolean);
		const kind = m >= 0 ? measure(r.c[m]) || (label.length ? "amount" : "skip") : "amount";
		const dt = num(r.c[col.dt]);
		const ct = num(r.c[col.ct]);
		// Рядок іншого показника стосується назви над ним
		if (kind !== "amount" || !label.length) {
			if (last && kind !== "skip" && m >= 0 && (!label.length || label.join(" ") === last.label)) last[kind] = { dt, ct };
			else if (label.length && kind !== "amount") nodes.push((last = { row: h.row + i + 2, l: r.l, label: label.join(" "), texts, [kind]: { dt, ct } }));
			return;
		}
		// Та сама назва після рядка кількості — не новий вузол
		if (last && m >= 0 && !last.amount && last.label === label.join(" ") && last.l === r.l) return void (last.amount = { dt, ct });
		nodes.push((last = { row: h.row + i + 2, l: r.l, label: label.join(" "), texts, amount: { dt, ct } }));
	});

	// Дерево: рахунок → субрахунок → аналітика
	const stack = [];
	const base = title ? { account: title[1], name: "", path: [], l: -1, isAccount: true, implied: true } : null;
	const list = [];
	for (const x of nodes) {
		if (TOTAL.test(x.label)) continue;
		const code = codeOf(x.label) || (x.texts.filter(Boolean).length > 1 ? codeOf(x.texts.filter(Boolean)[0]) : "");
		let parent = null;
		let account = false;
		if (leveled) {
			while (stack.length && stack[stack.length - 1].l >= x.l) stack.pop();
			parent = stack[stack.length - 1] || base;
			// Вкладений код — субрахунок, лише коли продовжує код рахунку над ним: інакше це номер договору чи артикул
			account = !!code && (parent && !parent.implied ? parent.isAccount && bare(code).startsWith(bare(parent.account)) && bare(code) !== bare(parent.account) : !base || bare(code).startsWith(bare(base.account)));
		} else {
			const cur = [...stack].reverse().find((s) => s.isAccount) || base;
			const sub = cur && code && bare(code).startsWith(bare(cur.account)) && bare(code) !== bare(cur.account);
			account = !!code && (known(bare(code)) || (!cur && !!code));
			if (account) {
				stack.length = 0;
				parent = sub ? cur : null;
			} else parent = cur;
		}
		const node = { ...x, isAccount: account, account: account ? code : parent ? parent.account : "", name: account ? x.label.slice(x.label.indexOf(code) + code.length).replace(/^[\s,–—-]+/, "") : "", path: account ? [] : [...(parent ? parent.path : []), x.label], children: 0 };
		if (parent && !parent.implied) parent.children++;
		if (!node.account) continue;
		list.push(node);
		if (leveled || account) stack.push(node);
	}
	// Рядок субрахунку без вкладеності: групою є рахунок, чий код продовжує інший
	const accounts = new Map();
	const leaves = [];
	for (const x of list) {
		if (x.isAccount && !accounts.has(bare(x.account))) accounts.set(bare(x.account), { code: bare(x.account), name: x.name, dt: D(0), ct: D(0), n: 0 });
		if (x.children) continue;
		if (x.isAccount && list.some((y) => y !== x && y.isAccount && bare(y.account).startsWith(bare(x.account)) && bare(y.account) !== bare(x.account))) continue;
		const a = x.amount || {};
		const cur = x.cur || {};
		const qty = x.qty || {};
		if (isZero(a.dt) && isZero(a.ct) && isZero(qty.dt) && isZero(qty.ct) && isZero(cur.dt) && isZero(cur.ct)) continue;
		// Валюта — окремий рівень аналітики
		const currency = x.path.find((s) => /^[A-Z]{3}$/.test(s)) || "";
		const code = bare(x.account);
		if (!accounts.has(code)) accounts.set(code, { code, name: "", dt: D(0), ct: D(0), n: 0 });
		const acc = accounts.get(code);
		// Від'ємний залишок — залишок іншої сторони
		const net = { dt: D(0), ct: D(0) };
		for (const [side, other] of [["dt", "ct"], ["ct", "dt"]]) {
			const v = D(a[side] || 0);
			if (v.sign() >= 0) net[side] = net[side].plus(v);
			else net[other] = net[other].plus(v.abs());
		}
		acc.dt = acc.dt.plus(net.dt);
		acc.ct = acc.ct.plus(net.ct);
		acc.n++;
		const s = (v) => (isZero(v) ? "" : D(v).abs().toString());
		leaves.push({ row: x.row, account: code, path: x.path.filter((p) => p !== currency), dt: net.dt.toString(), ct: net.ct.toString(), qty_dt: s(qty.dt), qty_ct: s(qty.ct), currency, cur_dt: s(cur.dt), cur_ct: s(cur.ct) });
	}
	return { pairs: h.pairs.map((p) => p.name), pair: at, accounts: [...accounts.values()].filter((a) => a.n).map((a) => ({ ...a, dt: a.dt.toFixed(2), ct: a.ct.toFixed(2) })), leaves };
}

module.exports = { MAX_ROWS, read, head, guess, records, pairsOf, balances, num, date, _test: { sheetRows, levels, codeOf, cellText } };
