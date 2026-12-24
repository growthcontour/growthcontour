"use strict";

/**
 * ПриватБанк як банк ядра (інтерфейс — controllers/finance/bank-api.js).
 *
 * У виписку йдуть лише проведені операції (PR_PR = r, FL_REAL = r); "проводиться" з'явиться пізніше, бо останні дні
 * перечитуються; сторновані (t) повертаються окремо. Напрям — лише за TRANTYPE (D — списання, C — надходження).
 * Номер операції — REF + REFN: одна проводка може мати кілька рядків.
 * Стани платежу: new, prepared, part_sign, signed, in_processing, success; zabrakovan, canceled, deleted — не відбудеться.
 * Платіж створюється непідписаним: підпис ставить людина в Приват24 для бізнесу.
 */
const money = require("../../../helpers/money");
const { isIban } = require("../../../controllers/finance/payment-formats");
const { zip } = require("../../../helpers/zip");
const api = require("./api");

const { D } = money;
const dmy = (d) => d.split("-").reverse().join("-");
const today = () => require("../../../controllers/finance/settlements").today();
const isUa = (v) => /^UA\d{27}$/.test(v) && isIban(v);
/** Код банку Держказначейства в IBAN (UA + 2 + 6 цифр) */
const TREASURY = "899998";

function iso(v) {
	const m = /^(\d{2})[.-](\d{2})[.-](\d{4})/.exec(String(v || ""));
	if (!m) throw api.fail(502, "response");
	return `${m[3]}-${m[2]}-${m[1]}`;
}
const num = (v) => {
	const s = String(v == null ? "" : v).replace(/\s/g, "").replace(",", ".");
	if (!money.isNumeric(s)) throw api.fail(502, "response");
	return D(s);
};
const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim() || null;
/** Банк заповнює відсутній код нулями */
const code = (v) => (clean(v) && !/^0+$/.test(clean(v)) ? clean(v) : null);
const extId = (t) => (t.REF ? `${t.REF}${t.REFN || ""}` : t.ID ? String(t.ID) : null);

function toLine(t) {
	const id = extId(t);
	if (!id || !["D", "C"].includes(t.TRANTYPE)) throw api.fail(502, "response");
	const sum = num(t.SUM).abs();
	return {
		ext_id: id, date: iso(t.DAT_OD || t.DATE_TIME_DAT_OD_TIM_P), amount: (t.TRANTYPE === "D" ? sum.neg() : sum).toString(), currency: clean(t.CCY),
		name: clean(t.AUT_CNTR_NAM), account: clean(t.AUT_CNTR_ACC), code: code(t.AUT_CNTR_CRF), purpose: clean(t.OSND), ref: clean(t.REF), pay_ref: clean(t.DLR),
	};
}
function split(rows) {
	const lines = [];
	const reversed = [];
	for (const t of rows) {
		if (t.FL_REAL && t.FL_REAL !== "r") continue;
		if (t.PR_PR === "t") reversed.push(extId(t));
		else if (!t.PR_PR || t.PR_PR === "r") lines.push(toLine(t));
	}
	return { lines, reversed: reversed.filter(Boolean) };
}

async function accounts(ctx) {
	await api.assertOpen(ctx);
	const rows = await api.balances(ctx, dmy(today()));
	const out = new Map();
	for (const r of rows) if (r.acc && !out.has(r.acc)) out.set(r.acc, { remote_id: String(r.acc), iban: String(r.acc), currency: String(r.currency || "UAH").toUpperCase(), name: clean(r.nameACC) || "", balance: r.balanceOut == null ? null : num(r.balanceOut).toFixed(2) });
	if (!out.size) throw api.fail(400, "no_accounts");
	return [...out.values()];
}

const balanceOn = async (ctx, acc, date) => (await api.balances(ctx, dmy(date), acc)).find((r) => String(r.acc) === acc) || null;
async function statement(ctx, { remote_id, from, to }) {
	// Без правильного рахунку банк віддає операції всіх рахунків разом
	if (!isUa(remote_id)) throw api.fail(400, "account");
	await api.assertOpen(ctx);
	const rows = (await api.transactions(ctx, remote_id, dmy(from), dmy(to))).filter((t) => !t.AUT_MY_ACC || String(t.AUT_MY_ACC) === remote_id);
	const first = await balanceOn(ctx, remote_id, from);
	const last = from === to ? first : await balanceOn(ctx, remote_id, to);
	return { ...split(rows), opening: first && first.balanceIn != null ? num(first.balanceIn).toFixed(4) : null, closing: last && last.balanceOut != null ? num(last.balanceOut).toFixed(4) : null };
}

/* ═══ Платежі ═══ */
const E = (key, vars) => ({ key: "modules.privatbank.e." + key, vars });
function check(o) {
	if (o.currency !== "UAH") return E("pay_currency");
	if (!isUa(o.payer.account)) return E("pay_payer");
	if (!isUa(o.receiver.account)) return E("pay_receiver");
	const meta = o.meta || {};
	// Рахунок ДПС у Казначействі: без коду виду сплати банк платіж не прийме
	const tax = o.kind === "tax" || o.receiver.account.slice(4, 10) === TREASURY;
	if (tax && !/^\d{1,3}$/.test(meta.tax_code || "")) return E("pay_treasury");
	if (!/^\d{8,10}$/.test(o.receiver.code || "")) return E("pay_code");
	if (o.purpose.length < 5 || (tax && o.purpose.length > 140)) return E("pay_purpose", { max: tax ? 140 : 420 });
	if (meta.actual_code && !/^\d{8,10}$/.test(meta.actual_code)) return E("pay_actual");
	if (meta.actual_name && (meta.actual_name.length < 3 || meta.actual_name.length > 70)) return E("pay_actual");
	return null;
}
async function create(ctx, o) {
	const meta = o.meta || {};
	const extra = {};
	if (o.date_value && o.date_value > today()) extra.payment_accept_date = o.date_value.split("-").reverse().join(".");
	// Структуроване призначення податкового платежу: код виду сплати — окремим полем, у призначенні його немає
	if (o.kind === "tax" || o.receiver.account.slice(4, 10) === TREASURY) extra.struct_code = meta.tax_code;
	if (meta.actual_code) extra.payer_ultmt_nceo = meta.actual_code;
	if (meta.actual_name) extra.payer_ultmt_name = meta.actual_name;
	const j = await api.createPayment(ctx, {
		...extra,
		document_number: String(o.number), payer_account: o.payer.account, recipient_account: o.receiver.account, recipient_nceo: o.receiver.code, payment_naming: o.receiver.name, payment_amount: D(o.amount).toFixed(2), payment_destination: o.purpose,
	});
	// Без номера платіж не знайти і не видалити: стан невідомий
	if (!j.payment_ref) throw api.fail(502, "response", {}, { uncertain: true });
	return { ref: j.payment_ref, pack: j.payment_pack_ref || null, status: j.payment_status || "new" };
}
async function status(ctx, ref) {
	const j = await api.getPayment(ctx, ref);
	const p = j.payment_status ? j : j.payment || (Array.isArray(j.payments) ? j.payments[0] : null) || {};
	return { status: p.payment_status || null, failed: ["zabrakovan", "canceled", "deleted"].includes(p.payment_status) };
}
const remove = (ctx, ref) => api.deletePayment(ctx, ref);

/** Звіт з додатками — архів, названий за основним файлом */
const upload = (ctx, { code, files }) => api.uploadReport(ctx, files.length === 1 ? { okpo: code, name: files[0].name, buffer: files[0].buffer } : { okpo: code, name: files[0].name.replace(/\.xml$/i, ".zip"), buffer: zip(files) });

module.exports = {
	title: "ПриватБанк",
	url: "https://24.privatbank.ua/",
	help: "modules.privatbank.help",
	fields: [{ key: "token", label: "modules.privatbank.token", secret: true, required: true }, { key: "id", label: "modules.privatbank.id" }],
	pace: 1100,
	overlap: 5,
	accounts,
	statement,
	payments: { check, create, status, remove },
	reports: { upload },
	split,
};
