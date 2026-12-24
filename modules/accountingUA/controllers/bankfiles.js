"use strict";

/**
 * Файли обміну з банками України:
 *   платіжні інструкції — iBank 2 UA (Content-Type=doc/ua_payment, Windows-1251) — імпорт у клієнт-банк;
 *   виписки — CSV iBank 2 UA ("Файл з роздільниками") і обмін 1С:Підприємство (1CClientBankExchange).
 * Опис формату iBank 2 UA — "Формати імпорту та експорту даних в системі iBank 2 UA. Технічний опис".
 *
 * Перевірка реквізитів в Україні: IBAN 29 знаків, код отримувача — ЄДРПОУ 8 цифр або РНОКПП 10 цифр.
 * Податки: реквізит "Призначення платежу" — код виду сплати і додаткова інформація запису (наказ Мінфіну № 148 від 22.03.2023).
 */
const { D } = require("../../../helpers/money");
const parsers = require("../../../controllers/finance/bank-parsers");
const { cp1251 } = require("./xml");

/* ═══ Перевірка інструкції ═══ */
/** Код виду сплати + додаткова інформація — структуроване призначення платежу до бюджету */
const taxPurpose = (o) => [o.meta && o.meta.tax_code, o.purpose].filter(Boolean).join(" ");
function check(o) {
	if (!/^UA\d{27}$/.test(o.receiver_account)) return { key: "modules.accountingUA.pay.e_iban" };
	const code = o.receiver_code || "";
	if (!/^(\d{8}|\d{9}|\d{10})$/.test(code)) return { key: "modules.accountingUA.pay.e_code" };
	if (o.kind === "tax" && !/^\d{3}$/.test((o.meta && o.meta.tax_code) || "")) return { key: "modules.accountingUA.pay.e_tax_code" };
	if (o.kind === "tax" && taxPurpose(o).length > 140) return { key: "payments.e.purpose_long", vars: { max: 136 } };
	return null;
}

/* ═══ iBank 2 UA: платіжні інструкції ═══ */
const dmy = (d) => (d ? d.split("-").reverse().join(".") : "");
const line = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").replace(/\\/g, "\\\\").trim();
function ibank2(orders) {
	const docs = orders.map((o) => {
		const f = {
			DATE_DOC: dmy(o.date_doc), NUM_DOC: o.number, AMOUNT: D(o.amount).toFixed(2), CLN_NAME: "", CLN_OKPO: "", CLN_ACCOUNT: o.payer.account, CLN_BANK_NAME: "", CLN_BANK_MFO: "", CLN_COUNTRY_CODE: "",
			RCPT_NAME: [...line(o.receiver.name)].slice(0, 40).join(""), RCPT_OKPO: o.receiver.code, RCPT_ACCOUNT: o.receiver.account, RCPT_BANK_NAME: "", RCPT_BANK_MFO: "", RCPT_COUNTRY_CODE: "",
			PAYMENT_DETAILS: line(o.kind === "tax" ? taxPurpose(o) : o.purpose), VALUE_DATE: o.date_value && o.date_value !== o.date_doc ? dmy(o.date_value) : "",
		};
		return Object.entries(f).map(([k, v]) => `${k}=${v}`).join("\r\n");
	});
	return cp1251(["Content-Type=doc/ua_payment", ...docs].join("\r\n\r\n") + "\r\n");
}

/* ═══ iBank 2 UA: виписка CSV ═══ */
// У заголовках банків латинська "i" замість української — порівнюються без різниці
const norm = (s) => String(s || "").toLowerCase().replace(/i/g, "і").replace(/["\s]+/g, " ").trim();
const IB = { iban: "рахунок", currency: "валюта", date: "дата операції", account: "рахунок кореспондента", code: "єдрпоу кореспондента", name: "кореспондент", doc: "документ", debit: "дебет", credit: "кредит", purpose: "призначення платежу" };
const detectIbank = (t) => {
	const h = norm(t.replace(/^\ufeff/, "").split(/\r?\n/, 1)[0]).split(";").map((x) => x.trim());
	return Object.values(IB).every((x) => h.includes(x));
};
function parseIbank(t) {
	const { headers, rows } = parsers.csvRows(t, { delimiter: ";" });
	const col = Object.fromEntries(Object.entries(IB).map(([k, name]) => [k, headers.find((h) => norm(h) === name)]));
	const lines = [];
	for (const r of rows) {
		const date = parsers.date(r[col.date], "dd.mm.yyyy");
		const db = parsers.num(r[col.debit]);
		const cr = parsers.num(r[col.credit]);
		const amount = cr && !D(cr).isZero() ? D(cr).toString() : db && !D(db).isZero() ? D(db).neg().toString() : null;
		if (!date || !amount) continue;
		lines.push({ date, amount, currency: String(r[col.currency] || "").toUpperCase().trim().slice(0, 3) || null, name: r[col.name] || null, account: r[col.account] || null, code: r[col.code] || null, purpose: r[col.purpose] || null, ref: r[col.doc] || null });
	}
	const cur = [...new Set(lines.map((l) => l.currency).filter(Boolean))];
	return { currency: cur.length === 1 ? cur[0] : null, lines };
}

/* ═══ 1CClientBankExchange ═══ */
const detect1c = (t) => /^\ufeff?\s*1CClientBankExchange/.test(t);
function parse1c(t) {
	const own = new Set();
	let opening = null;
	let closing = null;
	let doc = null;
	let acc = false;
	const docs = [];
	for (const raw of t.split(/\r?\n/)) {
		const s = raw.trim();
		const i = s.indexOf("=");
		const k = i < 0 ? s : s.slice(0, i);
		const v = i < 0 ? "" : s.slice(i + 1).trim();
		if (k === "СекцияДокумент") doc = {};
		else if (k === "КонецДокумента") (doc && docs.push(doc), (doc = null));
		else if (k === "СекцияРасчСчет") acc = true;
		else if (k === "КонецРасчСчет") acc = false;
		else if (doc) doc[k] = doc[k] ? `${doc[k]} ${v}`.trim() : v;
		else if (k === "РасчСчет" && v) own.add(v.replace(/\s/g, ""));
		else if (acc && k === "НачальныйОстаток" && opening === null) opening = parsers.num(v);
		else if (acc && k === "КонечныйОстаток") closing = parsers.num(v);
	}
	const lines = [];
	for (const d of docs) {
		const sum = parsers.num(d["Сумма"]);
		if (!sum || D(sum).isZero()) continue;
		const from = String(d["ПлательщикСчет"] || d["ПлательщикРасчСчет"] || "").replace(/\s/g, "");
		const to = String(d["ПолучательСчет"] || d["ПолучательРасчСчет"] || "").replace(/\s/g, "");
		// Напрям — за власним рахунком; якщо файл його не містить, — за датою списання чи надходження
		const out = own.has(from) ? true : own.has(to) ? false : !!d["ДатаСписано"] && !d["ДатаПоступило"];
		const date = parsers.date((out ? d["ДатаСписано"] : d["ДатаПоступило"]) || d["Дата"], "dd.mm.yyyy");
		if (!date) continue;
		const side = out ? "Получатель" : "Плательщик";
		lines.push({ date, amount: (out ? D(sum).abs().neg() : D(sum).abs()).toString(), currency: null, name: d[`${side}1`] || d[side] || null, account: (out ? to : from) || null, code: d[`${side}ИНН`] || d[`${side}ЕДРПОУ`] || null, purpose: d["НазначениеПлатежа"] || d["НазначениеПлатежа1"] || null, ref: d["Номер"] || null });
	}
	// Залишки файла стосуються одного рахунку: у файлі з кількома їх не беремо
	return { currency: null, opening: own.size > 1 ? null : opening, closing: own.size > 1 ? null : closing, lines };
}

function register() {
	const formats = require("../../../controllers/finance/payment-formats");
	formats.register("ibank2_ua", { names: { en: "iBank 2 UA (text)", uk: "iBank 2 UA (текстовий)" }, ext: "txt", mime: "text/plain", check: (o) => check({ ...o, receiver_account: o.receiver.account, receiver_code: o.receiver.code }) || (o.currency !== "UAH" ? { key: "modules.accountingUA.pay.e_currency" } : null), build: ibank2 });
	require("../../../controllers/finance/payments").registerCheck("UA", check);
	parsers.register("ibank2_csv", { names: { en: "iBank 2 UA (CSV)" }, detect: detectIbank, parse: parseIbank });
	parsers.register("exchange_1c", { names: { en: "1CClientBankExchange" }, detect: detect1c, parse: parse1c });
}

module.exports = { register, check, taxPurpose, ibank2, detectIbank, parseIbank, detect1c, parse1c };
