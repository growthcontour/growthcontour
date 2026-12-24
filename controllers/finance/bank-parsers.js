"use strict";

/**
 * Розбір банківських виписок у єдиний вигляд (етап F6). Без залежностей від країни і банку:
 *   camt.053 (ISO 20022 XML) — міжнародний стандарт (ЄС, SEPA, більшість банків світу);
 *   MT940 (SWIFT) — старіший стандарт, досі в багатьох банках;
 *   CSV — будь-який банк: колонки задаються профілем рахунку (money_accounts.import_profile);
 *   національні формати додають модулі країн: register(код, { names, detect(text, fileName), parse(text) → { currency, opening, closing, lines } }).
 *
 * Результат: { format, currency, opening, closing, from, to, lines: [{ date, amount (рядок зі знаком), currency,
 *   name, account, code, purpose, ref }] }. Помилки — Error з message = ключ локалі bank.e.*.
 */
const money = require("../../helpers/money");

const fail = (key, vars) => Object.assign(new Error(key), { status: 400, vars });

/** Текст файлу: UTF-8 (з BOM чи без); якщо в UTF-8 є биті символи — Windows-1251 (часто в банках СНД) */
function decode(buf) {
	let s = buf.toString("utf8");
	if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
	if (s.includes("�")) {
		try {
			s = new TextDecoder("windows-1251").decode(buf);
		} catch (e) {}
	}
	return s;
}

const extra = new Map();
function register(code, f) {
	if (!/^[a-z][a-z0-9_]{1,31}$/.test(code) || typeof f.parse !== "function" || typeof f.detect !== "function") throw new Error(`bank statement format: ${code}`);
	extra.set(code, f);
}
const extraFormats = (lang) => [...extra].map(([code, f]) => ({ code, name: (f.names && (f.names[lang] || f.names.en)) || code }));

function detect(text, fileName = "") {
	for (const [code, f] of extra) if (f.detect(text, fileName)) return code;
	if (/<Document[\s>][\s\S]*camt\.05[234]/i.test(text.slice(0, 4000)) || /<BkToCstmrStmt>/.test(text)) return "camt053";
	if (/^:20:/m.test(text) && /^:61:/m.test(text)) return "mt940";
	if (/\.(sta|mt940|940)$/i.test(fileName)) return "mt940";
	return "csv";
}

/* ─── Числа й дати ─── */
/** "1 234,56" / "1,234.56" / "-1234.5" / "1.234,56" → рядок для money.D */
function num(v) {
	let s = String(v == null ? "" : v).replace(/[\s ']/g, "").replace(/[^\d,.\-+]/g, "");
	if (!s) return null;
	const lastComma = s.lastIndexOf(",");
	const lastDot = s.lastIndexOf(".");
	if (lastComma > -1 && lastDot > -1) s = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
	else if (lastComma > -1) s = s.replace(",", ".");
	try {
		return money.D(s).toString();
	} catch (e) {
		return null;
	}
}

/** Дата за форматом профілю (dd.mm.yyyy, yyyy-mm-dd, mm/dd/yyyy, dd/mm/yyyy, yyyymmdd); час відкидається */
function date(v, fmt = "auto") {
	const s = String(v || "").trim().split(/[ T]/)[0];
	let y, m, d;
	const take = (re, order) => {
		const r = re.exec(s);
		if (!r) return false;
		[y, m, d] = order.map((i) => r[i]);
		return true;
	};
	if (fmt === "yyyy-mm-dd" || (fmt === "auto" && /^\d{4}-\d{1,2}-\d{1,2}$/.test(s))) take(/^(\d{4})-(\d{1,2})-(\d{1,2})$/, [1, 2, 3]);
	else if (fmt === "yyyymmdd" || (fmt === "auto" && /^\d{8}$/.test(s))) take(/^(\d{4})(\d{2})(\d{2})$/, [1, 2, 3]);
	else if (fmt === "mm/dd/yyyy") take(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/, [3, 1, 2]);
	else if (fmt === "dd/mm/yyyy") take(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/, [3, 2, 1]);
	else take(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/, [3, 2, 1]); // dd.mm.yyyy — найпоширеніше
	if (!y) return null;
	if (String(y).length === 2) y = "20" + y;
	const out = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
	return /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(out) ? out : null;
}

/* ─── camt.053 ─── */
const tag = (xml, name) => {
	const m = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(xml);
	return m ? m[1] : null;
};
const tags = (xml, name) => [...xml.matchAll(new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`, "g"))].map((m) => m[1]);
const text = (v) =>
	v == null
		? null
		: String(v)
				.replace(/<[^>]+>/g, " ")
				.replace(/&lt;/g, "<")
				.replace(/&gt;/g, ">")
				.replace(/&quot;/g, '"')
				.replace(/&apos;/g, "'")
				.replace(/&amp;/g, "&")
				.replace(/\s+/g, " ")
				.trim() || null;

function camt(xml) {
	const stmt = tag(xml, "Stmt");
	if (!stmt) throw fail("bank.e.format");
	const currency = (/<Acct>[\s\S]*?<Ccy>([A-Z]{3})<\/Ccy>/.exec(stmt) || [])[1] || null;
	// Сальдо: OPBD — вхідне, CLBD — вихідне
	let opening = null;
	let closing = null;
	for (const b of tags(stmt, "Bal")) {
		const code = text(tag(tag(b, "CdOrPrtry") || "", "Cd"));
		const amt = num(text(tag(b, "Amt")));
		const sign = text(tag(b, "CdtDbtInd")) === "DBIT" ? -1 : 1;
		const v = amt === null ? null : money.D(amt).times(sign).toString();
		if (code === "OPBD" || code === "PRCD") opening = opening ?? v;
		if (code === "CLBD") closing = v;
	}
	const lines = [];
	for (const e of tags(stmt, "Ntry")) {
		const amt = num(text(tag(e, "Amt")));
		if (amt === null) continue;
		const credit = text(tag(e, "CdtDbtInd")) === "CRDT";
		const ccy = (/<Amt[^>]*Ccy="([A-Z]{3})"/.exec(e) || [])[1] || currency;
		const d = date(text(tag(tag(e, "BookgDt") || "", "Dt")) || text(tag(tag(e, "BookgDt") || "", "DtTm")) || text(tag(tag(e, "ValDt") || "", "Dt")));
		const tx = tag(e, "TxDtls") || "";
		// Контрагент — протилежна сторона: для надходження платник (Dbtr), для списання отримувач (Cdtr)
		const side = credit ? "Dbtr" : "Cdtr";
		const parties = tag(tx, "RltdPties") || "";
		const party = tag(parties, side) || "";
		const name = text(tag(party, "Nm")) || text(tag(tag(party, "Pty") || "", "Nm"));
		const acct = tag(parties, side + "Acct") || "";
		const iban = text(tag(acct, "IBAN")) || text(tag(tag(acct, "Othr") || "", "Id"));
		const code = text(tag(tag(tag(party, "OrgId") || tag(party, "PrvtId") || "", "Othr") || "", "Id"));
		const purpose = tags(tag(tx, "RmtInf") || tag(e, "RmtInf") || "", "Ustrd").map(text).filter(Boolean).join(" ") || text(tag(e, "AddtlNtryInf"));
		const ref = text(tag(e, "AcctSvcrRef")) || text(tag(tag(tx, "Refs") || "", "AcctSvcrRef")) || text(tag(tag(tx, "Refs") || "", "EndToEndId"));
		if (!d) continue;
		lines.push({ date: d, amount: credit ? amt : money.D(amt).neg().toString(), currency: ccy, name, account: iban, code, purpose, ref });
	}
	return { format: "camt053", currency, opening, closing, lines };
}

/* ─── MT940 ─── */
function mt940(txt) {
	const t = txt.replace(/\r/g, "");
	let currency = null;
	let opening = null;
	let closing = null;
	const bal = (s) => {
		const m = /^([CD])(\d{6})([A-Z]{3})([\d,]+)/.exec(s || "");
		if (!m) return null;
		currency = currency || m[3];
		const v = money.D(num(m[4]));
		return (m[1] === "D" ? v.neg() : v).toString();
	};
	// Поля: рядок, що починається з :NN[A]:, і продовження до наступного поля
	const fields = [];
	for (const line of t.split("\n")) {
		const m = /^:(\d{2}[A-Z]?):(.*)$/.exec(line);
		if (m) fields.push({ tag: m[1], val: m[2] });
		else if (fields.length && !/^-}?$/.test(line.trim())) fields[fields.length - 1].val += "\n" + line;
	}
	const lines = [];
	let cur = null;
	for (const f of fields) {
		if (f.tag === "60F" || f.tag === "60M") opening = opening ?? bal(f.val);
		else if (f.tag === "62F" || f.tag === "62M") closing = bal(f.val);
		else if (f.tag === "61") {
			// YYMMDD[MMDD]C|D|RC|RD[третя літера валюти]сума N/F + код[референс][//банківський реф]
			const m = /^(\d{6})(\d{4})?(R?[CD])([A-Z])?([\d,]+)([NF][A-Z0-9]{3})?([^\n/]*)(?:\/\/([^\n]*))?/.exec(f.val);
			if (!m) continue;
			const d = date("20" + m[1], "yyyymmdd");
			const v = money.D(num(m[5]));
			const debit = m[3] === "D" || m[3] === "RC"; // RC — сторно кредиту
			cur = { date: d, amount: (debit ? v.neg() : v).toString(), currency, name: null, account: null, code: null, purpose: null, ref: (m[8] || m[7] || "").trim() || null };
			lines.push(cur);
		} else if (f.tag === "86" && cur) {
			const v = f.val.replace(/\n/g, "");
			// Структуроване поле ?20–?29 — призначення, ?32/?33 — назва, ?31 — рахунок, ?30 — банк
			if (/\?\d{2}/.test(v)) {
				const parts = {};
				for (const p of v.split("?").slice(1)) parts[p.slice(0, 2)] = (parts[p.slice(0, 2)] || "") + p.slice(2);
				cur.purpose = Object.keys(parts).filter((k) => k >= "20" && k <= "29").sort().map((k) => parts[k]).join("").trim() || null;
				cur.name = ((parts["32"] || "") + (parts["33"] || "")).trim() || null;
				cur.account = (parts["31"] || "").trim() || null;
			} else {
				// Неструктуроване (/NAME/…/REMI/…) або просто текст
				const nm = /\/NAME\/([^/]*)/.exec(v);
				const remi = /\/REMI\/([^/]*)/.exec(v);
				const iban = /\/IBAN\/([^/]*)/.exec(v) || /\b([A-Z]{2}\d{2}[A-Z0-9]{10,30})\b/.exec(v);
				cur.name = nm ? nm[1].trim() : null;
				cur.purpose = (remi ? remi[1] : v).trim() || null;
				cur.account = iban ? iban[1].trim() : null;
			}
			cur.currency = currency;
		}
	}
	lines.forEach((l) => (l.currency = l.currency || currency));
	return { format: "mt940", currency, opening, closing, lines: lines.filter((l) => l.date) };
}

/* ─── CSV ─── */
/** RFC 4180: лапки, подвоєні лапки, переноси всередині лапок; рядки → масиви клітинок */
function splitCsv(text, delimiter) {
	const out = [];
	let row = [];
	let cell = "";
	let q = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (q) {
			if (ch === '"') {
				if (text[i + 1] === '"') (cell += '"'), i++;
				else q = false;
			} else cell += ch;
		} else if (ch === '"' && cell.trim() === "") (q = true), (cell = "");
		else if (ch === delimiter) (row.push(cell.trim()), (cell = ""));
		else if (ch === "\n") {
			row.push(cell.trim());
			if (row.some((x) => x !== "")) out.push(row);
			row = [];
			cell = "";
		} else cell += ch;
	}
	row.push(cell.trim());
	if (row.some((x) => x !== "")) out.push(row);
	return out;
}

/**
 * Профіль: { delimiter: "auto" | ";" | "," | "\t", skip: рядків до заголовка, date_format, columns: {
 *   date, amount | (debit, credit), currency, name, account, code, purpose, ref } } — назви колонок заголовка.
 */
function csvRows(txt, profile = {}) {
	const lines = txt.replace(/\r/g, "").split("\n");
	const skip = Math.max(0, Math.min(50, parseInt(profile.skip, 10) || 0));
	const body = lines.slice(skip).join("\n");
	let delimiter = profile.delimiter && profile.delimiter !== "auto" ? (profile.delimiter === "tab" ? "\t" : profile.delimiter) : null;
	if (!delimiter) {
		const head = lines[skip] || "";
		const counts = [";", ",", "\t", "|"].map((d) => [d, head.split(d).length]);
		delimiter = counts.sort((a, b) => b[1] - a[1])[0][0];
	}
	const raw = splitCsv(body.replace(/^\uFEFF/, ""), delimiter);
	if (!raw.length) throw fail("bank.e.empty");
	// Заголовок: порожні й однакові назви — #номер, щоб кожна колонка мала власне ім'я
	const seen = new Set();
	const headers = raw[0].map((h, i) => {
		let n = String(h || "").trim() || `#${i + 1}`;
		if (seen.has(n)) n = `${n} #${i + 1}`;
		seen.add(n);
		return n;
	});
	const rows = raw.slice(1, 100001).map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ""])));
	return { delimiter, headers, rows };
}

function csv(txt, profile) {
	const p = profile || {};
	const c = p.columns || {};
	if (!c.date || (!c.amount && !c.debit && !c.credit)) throw fail("bank.e.profile");
	const { rows } = csvRows(txt, p);
	const lines = [];
	for (const r of rows) {
		const d = date(r[c.date], p.date_format || "auto");
		if (!d) continue;
		let amount = null;
		if (c.amount) amount = num(r[c.amount]);
		else {
			const cr = num(r[c.credit]);
			const db = num(r[c.debit]);
			if (cr && !money.D(cr).isZero()) amount = money.D(cr).abs().toString();
			else if (db && !money.D(db).isZero()) amount = money.D(db).abs().neg().toString();
		}
		if (amount === null || money.D(amount).isZero()) continue;
		// Деякі банки показують списання додатним числом і окремою колонкою напрямку
		if (c.direction && r[c.direction] && /^(d|dr|debit|дебет|списання|-)/i.test(String(r[c.direction]).trim())) amount = money.D(amount).abs().neg().toString();
		const pick = (k) => (c[k] && r[c[k]] ? String(r[c[k]]).trim().slice(0, k === "purpose" ? 1000 : 255) : null);
		lines.push({ date: d, amount, currency: (pick("currency") || "").toUpperCase().slice(0, 3) || null, name: pick("name"), account: pick("account"), code: pick("code"), purpose: pick("purpose"), ref: pick("ref") });
	}
	return { format: "csv", currency: null, opening: null, closing: null, lines };
}

/** Розібрати файл; format — "auto" або конкретний */
function parse(buf, { fileName = "", format = "auto", profile = null } = {}) {
	const t = decode(buf);
	const f = format === "auto" ? detect(t, fileName) : format;
	const out = extra.has(f) ? { format: f, currency: null, opening: null, closing: null, ...extra.get(f).parse(t) } : f === "camt053" ? camt(t) : f === "mt940" ? mt940(t) : csv(t, profile);
	if (!out.lines.length) throw fail("bank.e.empty");
	const dates = out.lines.map((l) => l.date).sort();
	return { ...out, from: dates[0], to: dates[dates.length - 1] };
}

module.exports = { register, extraFormats, parse, detect, decode, csvRows, num, date };
