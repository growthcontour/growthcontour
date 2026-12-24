"use strict";
const { isEmail } = require("../../helpers/security");

/**
 * Надсилання виданого документа клієнту email-листом з PDF у вкладенні.
 *
 * Відправник — основний відправник розсилок ("Розсилки → Налаштування → Відправники": SMTP магазину,
 * ім'я й адреса магазину). Якщо його немає — системна пошта (configMail).
 * Без Chromium (PDF недоступний) у вкладенні йде HTML-файл документа.
 * Тема й текст листа за замовчуванням — мовою документа (documents.mail.*), менеджер може змінити.
 */
const nodemailer = require("nodemailer");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const i18n = require("../../config/i18n/i18n");
const logging = require("../../logging/logging");
const documents = require("./documents");
const pdf = require("./pdf");

const P = config.get("configDatabase").prefix;
const httpErr = (status, message, params) => Object.assign(new Error(message), { status, params });
const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const EMAIL_RE = { test: isEmail };

let systemTransport = null;
function systemSender() {
	const m = config.get("configMail");
	if (!m || !m.host || !m.from_email) return null;
	if (!systemTransport) systemTransport = nodemailer.createTransport({ host: m.host, port: m.port, secure: m.secure, auth: { user: m.user, pass: m.pass } });
	return { send: (mail) => systemTransport.sendMail(mail), from: { name: m.from_name || "", address: m.from_email }, replyTo: null };
}

async function shopSender() {
	try {
		const senders = require("../mailing/sender");
		const s = await senders.getDefault();
		if (s) return { send: (mail) => senders.send(s, mail), from: { name: s.from_name, address: s.from_email }, replyTo: s.reply_to || null };
	} catch (e) {
		logging.warn({ module: "documents", err: e }, "mailing sender unavailable");
	}
	return systemSender();
}

/** Значення форми листа за замовчуванням: адреса клієнта, тема, текст мовою документа. entity — order | deal */
async function formFor(entity, idEntity, idDoc) {
	const d = await documents.loadFor(entity, idEntity, idDoc);
	const data = json(d.data, {}) || {};
	const iso = entity === "order" ? await isoOfOrder(idEntity) : process.env.APP_LOCALE || "uk";
	const vars = { title: (data.doc && data.doc.title) || d.type, number: d.number, order: (data.order && data.order.reference) || "", seller: (data.seller && data.seller.name) || "" };
	let email = (data.buyer && data.buyer.email) || "";
	if (entity === "order") {
		const [[o]] = await pool.query(`SELECT client FROM \`${P}orders\` WHERE id = ?`, [idEntity]);
		const c = json(o && o.client, {}) || {};
		email = c.email || email;
	}
	return {
		to: email,
		subject: i18n.__({ phrase: "documents.mail.subject", locale: iso }, vars),
		message: i18n.__({ phrase: entity === "deal" ? "documents.mail.body_deal" : "documents.mail.body", locale: iso }, vars),
		attachment: pdf.available() ? "pdf" : "html",
	};
}

async function isoOfOrder(idOrder) {
	const [[r]] = await pool.query(`SELECT l.iso FROM \`${P}orders\` o LEFT JOIN \`${P}languages\` l ON l.id = o.id_lang WHERE o.id = ?`, [idOrder]);
	return (r && r.iso) || process.env.APP_LOCALE || "uk";
}

/** Надіслати: body { to, subject, message }; порожні поля — значення за замовчуванням */
async function sendFor(entity, idEntity, idDoc, body, idUser, source) {
	const d = await documents.loadFor(entity, idEntity, idDoc);
	if (d.status !== "issued") throw httpErr(409, d.status === "void" ? "documents.e.void" : "documents.e.not_latest");
	const def = await formFor(entity, idEntity, idDoc);
	const to = String((body && body.to) || def.to || "").trim().toLowerCase();
	if (!EMAIL_RE.test(to) || to.length > 254) throw httpErr(400, "documents.e.email");
	const subject = String((body && body.subject) || def.subject).replace(/[\r\n]+/g, " ").trim().slice(0, 200);
	let message = String((body && body.message) || def.message).slice(0, 5000);
	// Попросити підписати онлайн: посилання на сторінку підпису — у кінці листа (мовою документа)
	if (body && body.sign) {
		const link = await require("./sign").linkFor(entity, idEntity, idDoc, idUser);
		const iso = json(d.data, {}).iso || process.env.APP_LOCALE || "uk";
		message += "\n\n" + i18n.__({ phrase: "documents.sign.mail_line", locale: iso }) + "\n" + link.url;
	}

	const sender = await shopSender();
	if (!sender) throw httpErr(409, "documents.e.no_sender");

	let attachment;
	if (pdf.available()) {
		const file = await documents.ensurePdf(d.id);
		attachment = { filename: documents.fileName(d), path: file, contentType: "application/pdf" };
	} else {
		attachment = { filename: documents.fileName(d).replace(/\.pdf$/, ".html"), content: d.html, contentType: "text/html; charset=utf-8" };
	}
	const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;max-width:640px">${message
		.split(/\r?\n\r?\n/)
		.map((p) => `<p>${esc(p).replace(/\r?\n/g, "<br>").replace(/(https?:\/\/[^\s<]+\/sign\/[0-9a-f]{32})/g, '<a href="$1">$1</a>')}</p>`)
		.join("")}</div>`;

	try {
		await sender.send({ from: sender.from, to, replyTo: sender.replyTo || undefined, subject, text: message, html, attachments: [attachment] });
	} catch (e) {
		logging.warn({ module: "documents", err: e, id: d.id }, "document email failed");
		throw httpErr(502, "documents.e.send", { detail: String(e.response || e.message).slice(0, 200) });
	}
	await documents.ENTITIES[entity].log(pool, idEntity, idUser, "document_sent", { id_document: d.id, type: d.type, number: d.number, to, channel: "email", sign: !!(body && body.sign) }, source || "manual");
	return { ok: true, to };
}

// Замовлення — колишні назви
const form = (idOrder, idDoc) => formFor("order", idOrder, idDoc);
const sendEmail = (idOrder, idDoc, body, idUser, source) => sendFor("order", idOrder, idDoc, body, idUser, source);

module.exports = { formFor, sendFor, form, sendEmail };
