"use strict";

/**
 * Вчасно.ЕДО як сервіс ЕДО ядра (інтерфейс — controllers/documents/edo.js).
 *
 * Статуси: 7000 завантажено; 7001 готовий до підпису й надсилання; 7002 у контрагента на перший підпис; 7003 не всі наші
 * підписи або не надіслано; 7004 підписав власник, чекає контрагента; 7006 відхилено; 7007 не всі підписи отримувача;
 * 7008 підписано всіма; 7010 надіслано підписантам (багатосторонній); 7011 анульовано.
 * Суми в API — цілі копійки гривні. vendor_id — наш ключ: за ним знаходимо документ, якщо відповідь загубилась.
 */
const { D } = require("../../../helpers/money");
const api = require("./api");

const KIND = { act: 1, invoice: 2, contract: 3, delivery: 5, handover: 11, quote: 15, packing: 15 };
const OUT = { 7000: "draft", 7001: "to_sign", 7002: "partner", 7003: "to_sign", 7004: "partner", 7006: "rejected", 7007: "partner", 7008: "done", 7010: "partner", 7011: "removed" };
const IN = { 7000: "partner", 7001: "partner", 7002: "to_sign", 7003: "partner", 7004: "to_sign", 7006: "rejected", 7007: "to_sign", 7008: "done", 7010: "to_sign", 7011: "removed" };
const day = (v) => (/^\d{4}-\d{2}-\d{2}/.test(v || "") ? String(v).slice(0, 10) : null);
const stamp = (v) => {
	const d = v ? new Date(v) : null;
	if (!d || isNaN(d)) return null;
	// Дата й час, як їх назвав сервіс (зі зсувом Києва), без перерахунку
	return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v) ? v.slice(0, 19).replace("T", " ") : `${String(v).slice(0, 10)} 00:00:00`;
};

function info(x, direction) {
	if (!x || !x.id) throw api.fail(502, "response");
	return {
		id: x.id, state: (direction === "in" ? IN : OUT)[Number(x.status)] || "partner", text: x.status_text || "", title: x.title || "", number: x.number || "", date: day(x.date), amount: x.amount == null ? null : D(x.amount).div(100).toFixed(4), currency: x.amount == null ? null : "UAH",
		kind: x.category == null ? null : `vchasno_${x.category}`.slice(0, 32), code: x.edrpou_owner || "", name: x.company_name || "", url: x.url || null, finished: stamp(x.date_finished),
	};
}

const check = (ctx) => api.call(ctx, "GET", "/company/billing");

async function send(ctx, d) {
	if (d.file.length > api.MAX_FILE) throw api.fail(400, "size");
	const form = new FormData();
	const name = `${d.title}`.replace(/[^\p{L}\p{N} .-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 100) || "document";
	// У назві файлу немає "_": інакше сервіс прочитав би з неї реквізити замість параметрів
	form.append("file", new Blob([d.file], { type: "application/pdf" }), `${name}.pdf`);
	const j = await api.call(ctx, "POST", "/documents", {
		write: true, form,
		query: {
			title: d.title, doc_number: d.number, date_document: d.date, category: KIND[d.kind] || 15, amount: d.currency === "UAH" ? D(d.amount).times(100).toFixed(0) : null, recipient_edrpou: d.code, recipient_emails: d.emails,
			first_sign_by: d.first, expected_owner_signatures: 1, expected_recipient_signatures: d.their_signs, vendor: "GrowthContour", vendor_id: d.key,
		},
	});
	const x = Array.isArray(j.documents) ? j.documents[0] : null;
	if (!x) throw api.fail(502, "response", {}, { uncertain: true });
	return info(x, "out");
}
async function find(ctx, key) {
	const list = await api.documents(ctx, "/documents", { vendor_id: key });
	const x = list.find((y) => y.vendor_id === key);
	return x ? info(x, "out") : null;
}
const listOf = (direction) => (direction === "in" ? "/incoming-documents" : "/documents");
const infoMany = async (ctx, ids, direction) => (await api.documents(ctx, listOf(direction), { ids })).map((x) => info(x, direction));
const incoming = async (ctx, from) => (await api.documents(ctx, "/incoming-documents", { date_sent_from: from })).map((x) => info(x, "in"));

const id = (v) => encodeURIComponent(String(v));
const deliver = (ctx, x) => api.call(ctx, "POST", `/documents/${id(x)}/send`, { body: {}, write: true });
const remove = (ctx, x) => api.call(ctx, "DELETE", `/documents/${id(x)}`, { write: true });
const reject = (ctx, x, text) => api.call(ctx, "POST", `/documents/${id(x)}/reject`, { body: { text }, write: true });
async function reason(ctx, x) {
	const j = await api.call(ctx, "GET", `/documents/${id(x)}/comments`);
	const list = (Array.isArray(j) ? j : Array.isArray(j.comments) ? j.comments : [j.comments]).filter((c) => c && c.type === "rejection");
	return list.length ? list.sort((a, b) => String(a.date_created).localeCompare(String(b.date_created))).pop().text : null;
}
const attach = (ctx, x, p7s) => api.call(ctx, "POST", `/documents/${id(x)}/signatures`, { body: { signature: p7s }, write: true });
async function file(ctx, x, kind) {
	const f = await api.call(ctx, "GET", `/documents/${id(x)}/${kind === "archive" ? "archive" : "original"}`, { raw: true });
	const m = /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(f.disposition);
	const ext = m ? /\.[a-z0-9]{2,5}$/i.exec(m[1]) : null;
	return { buffer: f.buffer, type: f.type, ext: ext ? ext[0].toLowerCase() : f.buffer.subarray(0, 4).toString() === "%PDF" ? ".pdf" : /xml/.test(f.type) ? ".xml" : ".bin" };
}
async function company(ctx, code) {
	const j = await api.call(ctx, "POST", "/check/company", { body: { edrpou: code } });
	return { name: j.name || "", registered: !!j.is_registered };
}

/* ═══ Вчасно.КЕП ═══ */
async function open(ctx, { key, seconds }) {
	const j = await api.call(ctx, "POST", "/cloud-signer/sessions/create", { body: { duration: seconds, client_id: key }, write: true });
	if (!j.authSessionId) throw api.fail(502, "response");
	return { session: j.authSessionId, mobile: !!j.isMobileLogged };
}
async function session(ctx, s) {
	const j = await api.call(ctx, "POST", "/cloud-signer/sessions/check", { body: { auth_session_id: s } });
	return { state: j.status === "init" ? "wait" : j.status === "ready" && j.token ? "ready" : "expired", token: j.token || null };
}
async function sign(ctx, { token, key, password, id: doc }) {
	try {
		await api.call(ctx, "POST", "/cloud-signer/sessions/sign-document", { body: { auth_session_token: token, client_id: key, password, document_id: doc }, write: true });
	} catch (e) {
		// Причина відмови стосується ключа, а не документа: решту цим паролем не підписувати
		throw Object.assign(e, { stop: true });
	}
}

module.exports = {
	title: "Вчасно.ЕДО",
	url: "https://edo.vchasno.ua/",
	help: "modules.vchasno.help",
	fields: [{ key: "token", label: "modules.vchasno.token", secret: true, required: true }],
	pace: 150,
	validCode: (v) => /^\d{8}$|^\d{9}$|^\d{10}$/.test(v),
	check, send, find, info: infoMany, incoming, deliver, remove, reject, reason, attach, file, company,
	cloud: { help: "modules.vchasno.cloud_help", open, check: session, sign },
};
