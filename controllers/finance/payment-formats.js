"use strict";

/**
 * Файли платіжних інструкцій для завантаження в банк (реєстр форматів).
 *   pain001 — ISO 20022 pain.001.001.03: SEPA і міжнародні перекази, приймають банки більшості країн;
 *   csv     — таблиця для звірки або банків без власного формату.
 * Національні формати додають модулі країн: register(код, { names, ext, mime, check(order), build(orders, ctx) → Buffer | рядок }).
 *
 * Платіж (order): { id, number, date_doc, date_value, amount "0.00", currency, purpose, kind, meta,
 *   payer: { name, code, account, bank, bank_code, country }, receiver: { name, code, account, bank, bank_code, country } }
 * check(order) → null або { key, vars } — ключ локалі, чому платіж не можна вивантажити в цьому форматі.
 */
const { D } = require("../../helpers/money");

const formats = new Map();
function register(code, f) {
	if (!/^[a-z][a-z0-9_]{1,31}$/.test(code) || typeof f.build !== "function") throw new Error(`payment format: ${code}`);
	formats.set(code, { ext: "txt", mime: "text/plain", check: () => null, ...f });
}
const get = (code) => formats.get(String(code || "")) || null;
const list = (lang) => [...formats].map(([code, f]) => ({ code, name: (f.names && (f.names[lang] || f.names.en)) || code }));

/** IBAN: довжина 15–34 і контрольне число ISO 13616 (залишок від ділення на 97 = 1) */
function isIban(v) {
	const s = String(v || "").replace(/\s/g, "").toUpperCase();
	if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
	let r = 0;
	for (const c of s.slice(4) + s.slice(0, 4)) for (const d of /\d/.test(c) ? c : String(c.charCodeAt(0) - 55)) r = (r * 10 + Number(d)) % 97;
	return r === 1;
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const cut = (s, n) => [...String(s || "").replace(/\s+/g, " ").trim()].slice(0, n).join("");
const BIC = /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/;

function pain001(orders, ctx) {
	const total = orders.reduce((s, o) => s.plus(o.amount), D(0)).toFixed(2);
	const agent = (tag, bic) => `<${tag}><FinInstnId>${BIC.test(bic || "") ? `<BIC>${bic}</BIC>` : "<Othr><Id>NOTPROVIDED</Id></Othr>"}</FinInstnId></${tag}>`;
	const account = (tag, acc, cur) => `<${tag}><Id>${isIban(acc) ? `<IBAN>${acc}</IBAN>` : `<Othr><Id>${esc(cut(acc, 34))}</Id></Othr>`}</Id>${cur ? `<Ccy>${cur}</Ccy>` : ""}</${tag}>`;
	// Один блок PmtInf — один рахунок списання, дата виконання і валюта
	const groups = new Map();
	for (const o of orders) {
		const k = [o.payer.account, o.date_value || o.date_doc, o.currency].join("|");
		if (!groups.has(k)) groups.set(k, []);
		groups.get(k).push(o);
	}
	let n = 0;
	const blocks = [...groups.values()].map((g) => {
		const p = g[0];
		const sepa = p.currency === "EUR" && g.every((o) => isIban(o.receiver.account));
		return `<PmtInf><PmtInfId>${esc(cut(`${ctx.id}-${++n}`, 35))}</PmtInfId><PmtMtd>TRF</PmtMtd><NbOfTxs>${g.length}</NbOfTxs><CtrlSum>${g.reduce((s, o) => s.plus(o.amount), D(0)).toFixed(2)}</CtrlSum>${sepa ? "<PmtTpInf><SvcLvl><Cd>SEPA</Cd></SvcLvl></PmtTpInf>" : ""}<ReqdExctnDt>${p.date_value || p.date_doc}</ReqdExctnDt><Dbtr><Nm>${esc(cut(p.payer.name, 70))}</Nm></Dbtr>${account("DbtrAcct", p.payer.account, p.currency)}${agent("DbtrAgt", p.payer.bank_code)}<ChrgBr>${sepa ? "SLEV" : "SHAR"}</ChrgBr>${g
			.map((o) => `<CdtTrfTxInf><PmtId><EndToEndId>${esc(cut(`${o.number}-${o.id}`, 35))}</EndToEndId></PmtId><Amt><InstdAmt Ccy="${o.currency}">${D(o.amount).toFixed(2)}</InstdAmt></Amt>${BIC.test(o.receiver.bank_code || "") ? agent("CdtrAgt", o.receiver.bank_code) : ""}<Cdtr><Nm>${esc(cut(o.receiver.name, 70))}</Nm></Cdtr>${account("CdtrAcct", o.receiver.account)}<RmtInf><Ustrd>${esc(cut(o.purpose, 140))}</Ustrd></RmtInf></CdtTrfTxInf>`)
			.join("")}</PmtInf>`;
	});
	return `<?xml version="1.0" encoding="UTF-8"?>\n<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03"><CstmrCdtTrfInitn><GrpHdr><MsgId>${esc(cut(ctx.id, 35))}</MsgId><CreDtTm>${ctx.now.slice(0, 19)}</CreDtTm><NbOfTxs>${orders.length}</NbOfTxs><CtrlSum>${total}</CtrlSum><InitgPty><Nm>${esc(cut(orders[0].payer.name, 70))}</Nm></InitgPty></GrpHdr>${blocks.join("")}</CstmrCdtTrfInitn></Document>\n`;
}
register("pain001", {
	names: { en: "ISO 20022 pain.001 (XML)" },
	ext: "xml",
	mime: "application/xml",
	check: (o) => ((o.purpose || "").replace(/\s+/g, " ").trim().length > 140 ? { key: "payments.e.purpose_long", vars: { max: 140 } } : null),
	build: pain001,
});

const cell = (v) => {
	let s = String(v == null ? "" : v);
	if (/^[=+\-@\t]/.test(s) && !/^-?\d/.test(s)) s = "'" + s;
	return /[";\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
register("csv", {
	names: { en: "CSV" },
	ext: "csv",
	mime: "text/csv",
	build: (orders) =>
		"\ufeff" +
		[["number", "date", "value_date", "payer", "payer_code", "payer_account", "receiver", "receiver_code", "receiver_account", "receiver_bank", "amount", "currency", "purpose"], ...orders.map((o) => [o.number, o.date_doc, o.date_value, o.payer.name, o.payer.code, o.payer.account, o.receiver.name, o.receiver.code, o.receiver.account, o.receiver.bank, D(o.amount).toFixed(2), o.currency, o.purpose])]
			.map((r) => r.map(cell).join(";"))
			.join("\r\n") +
		"\r\n",
});

module.exports = { register, get, list, isIban };
