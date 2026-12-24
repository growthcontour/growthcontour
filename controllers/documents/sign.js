"use strict";

/**
 * Онлайн-підпис документа клієнтом (рахунок, акт, договір, комерційна пропозиція…).
 *   - Менеджер створює посилання на підпис (або додає його в лист із документом).
 *   - Клієнт відкриває /sign/<token>: бачить документ, вказує ім'я, малює підпис і погоджується.
 *   - Зберігаються: підпис (зображення), ім'я, час, IP, браузер і SHA-256 сторінки документа на момент підпису —
 *     документ після підпису не змінюється (видані документи — знімок), тож відповідність можна перевірити.
 *   - Сторінка з підписом доступна за тим самим посиланням; у списку документів — позначка "Підписано".
 *   - Подія в історії замовлення / угоди й сповіщення відповідальному менеджеру.
 *   - Перше відкриття клієнтом: позначка "Переглянуто", подія в історії й сповіщення менеджеру.
 *   - Для угоди — події автоматизацій document_viewed / document_signed / document_declined (фільтр — тип документа).
 * Таблиця створюється сама: <prefix>documents_signatures.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const logging = require("../../logging/logging");
const documents = require("./documents");

const T = `\`${P}documents_signatures\``;
const SIG_MAX = 300 * 1024;
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const sha = (s) => crypto.createHash("sha256").update(String(s || "")).digest("hex");
const appUrl = () => String(process.env.APP_URL || "").replace(/\/+$/, "");

let ready = null;
function ensureSchema() {
	if (!ready)
		ready = pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${T} (
				  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
				  id_document BIGINT UNSIGNED NOT NULL,
				  token CHAR(32) NOT NULL,
				  status VARCHAR(16) NOT NULL DEFAULT 'pending' COMMENT 'pending, signed, declined',
				  signer_name VARCHAR(255) NULL,
				  signature MEDIUMTEXT NULL COMMENT 'data:image/png;base64',
				  doc_hash CHAR(64) NULL COMMENT 'SHA-256 сторінки документа на момент підпису',
				  ip VARCHAR(64) NULL,
				  user_agent VARCHAR(512) NULL,
				  decline_reason VARCHAR(1000) NULL,
				  id_user INT UNSIGNED NULL COMMENT 'хто створив посилання',
				  date_add DATETIME NOT NULL,
				  date_signed DATETIME NULL,
				  date_viewed DATETIME NULL COMMENT 'перше відкриття клієнтом',
				  views INT UNSIGNED NOT NULL DEFAULT 0,
				  PRIMARY KEY (id),
				  UNIQUE KEY uq_token (token),
				  KEY idx_document (id_document)
				) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
			)
			// Таблиця з попередньої версії — без колонок перегляду
			.then(async () => {
				const [cols] = await pool.query(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [P + "documents_signatures"]);
				const have = new Set(cols.map((x) => x.c));
				if (!have.has("date_viewed")) await pool.query(`ALTER TABLE ${T} ADD COLUMN date_viewed DATETIME NULL COMMENT 'перше відкриття клієнтом' AFTER date_signed`);
				if (!have.has("views")) await pool.query(`ALTER TABLE ${T} ADD COLUMN views INT UNSIGNED NOT NULL DEFAULT 0 AFTER date_viewed`);
			})
			.catch((e) => ((ready = null), Promise.reject(e)));
	return ready;
}

const urlOf = (token) => `${appUrl()}/sign/${token}`;

/** Посилання на підпис виданого документа (одне активне на документ: є — повертається те саме) */
async function linkFor(entity, idEntity, idDoc, idUser) {
	await ensureSchema();
	const d = await documents.loadFor(entity, idEntity, idDoc);
	if (d.status !== "issued") throw httpErr(409, d.status === "void" ? "documents.e.void" : "documents.e.not_latest");
	const [[have]] = await pool.query(`SELECT token, status FROM ${T} WHERE id_document = ? AND status IN ('pending', 'signed') ORDER BY id DESC LIMIT 1`, [d.id]);
	if (have) return { url: urlOf(have.token), status: have.status };
	const token = crypto.randomBytes(16).toString("hex");
	await pool.query(`INSERT INTO ${T} (id_document, token, status, id_user, date_add) VALUES (?, ?, 'pending', ?, NOW())`, [d.id, token, idUser || null]);
	return { url: urlOf(token), status: "pending" };
}

/** Стан підписів для списку документів: Map id_document → { status, url, signer_name, date_signed } */
async function stateOf(ids) {
	const out = new Map();
	if (!ids.length) return out;
	await ensureSchema();
	const [rows] = await pool.query(`SELECT s.id_document, s.token, s.status, s.signer_name, s.date_signed, s.date_viewed, s.views, s.doc_hash = SHA2(d.html, 256) AS intact
		   FROM ${T} s JOIN \`${P}documents\` d ON d.id = s.id_document WHERE s.id_document IN (?) AND s.status <> 'declined' ORDER BY s.id`, [ids]);
	rows.forEach((r) => out.set(Number(r.id_document), { status: r.status, url: urlOf(r.token), signer_name: r.signer_name, date_signed: r.date_signed, date_viewed: r.date_viewed, views: Number(r.views) || 0, broken: r.status === "signed" && r.intact !== null && !Number(r.intact) }));
	return out;
}

/** Для публічної сторінки: документ і стан підпису */
async function byToken(token) {
	if (!/^[0-9a-f]{32}$/.test(String(token || ""))) return null;
	await ensureSchema();
	const [[s]] = await pool.query(`SELECT * FROM ${T} WHERE token = ?`, [token]);
	if (!s) return null;
	const [[d]] = await pool.query(`SELECT id, type, entity, id_entity, number, date_doc, total, currency, status, html, data FROM \`${P}documents\` WHERE id = ?`, [s.id_document]);
	if (!d) return null;
	return { sign: s, doc: d };
}

/** Сторінка документа з блоком підпису (для показу після підпису й для друку) */
function signedHtml(doc, s, t) {
	const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
	const block = `<div style="max-width:190mm;margin:16px auto;padding:12px;border:1px solid #198754;font:12px Arial,sans-serif;page-break-inside:avoid">
<b>${esc(t("signed_block"))}</b><br>${esc(t("signer"))}: ${esc(s.signer_name)}<br>${esc(t("signed_at"))}: ${esc(new Date(s.date_signed).toISOString().replace("T", " ").slice(0, 19))} UTC · IP ${esc(s.ip || "")}<br>
<img alt="" src="${esc(s.signature)}" style="max-height:90px;margin-top:6px"><br><span style="color:#666">SHA-256: ${esc(s.doc_hash)}</span></div>`;
	return /<\/body>/i.test(doc.html) ? doc.html.replace(/<\/body>/i, block + "</body>") : doc.html + block;
}

/** Підписати: { name, signature (data:image/png;base64), agree } */
async function sign(token, b, meta) {
	const r = await byToken(token);
	if (!r) throw httpErr(404, "documents.sign.e.not_found");
	if (r.doc.status !== "issued") throw httpErr(409, r.doc.status === "void" ? "documents.sign.e.void" : "documents.sign.e.replaced");
	if (r.sign.status !== "pending") throw httpErr(409, "documents.sign.e.done");
	const name = String(b.name || "").trim().slice(0, 255);
	const sig = String(b.signature || "");
	if (!name) throw httpErr(400, "documents.sign.e.name");
	if (!b.agree) throw httpErr(400, "documents.sign.e.agree");
	if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(sig) || sig.length > SIG_MAX || sig.length < 200) throw httpErr(400, "documents.sign.e.signature");
	const [u] = await pool.query(
		`UPDATE ${T} SET status = 'signed', signer_name = ?, signature = ?, doc_hash = ?, ip = ?, user_agent = ?, date_signed = NOW() WHERE id = ? AND status = 'pending'`,
		[name, sig, sha(r.doc.html), String(meta.ip || "").slice(0, 64), String(meta.ua || "").slice(0, 512), r.sign.id]
	);
	if (!u.affectedRows) throw httpErr(409, "documents.sign.e.done");
	// Виправлену версію підписано — попередня втрачає чинність
	await documents.superseded(r.doc.id);
	afterSigned(r, name).catch((e) => logging.error(e));
	return { ok: true };
}

/** Відмовитись від підпису з причиною */
async function decline(token, b, meta) {
	const r = await byToken(token);
	if (!r) throw httpErr(404, "documents.sign.e.not_found");
	if (r.sign.status !== "pending") throw httpErr(409, "documents.sign.e.done");
	const reason = String(b.reason || "").trim().slice(0, 1000) || null;
	await pool.query(`UPDATE ${T} SET status = 'declined', decline_reason = ?, ip = ?, user_agent = ?, date_signed = NOW() WHERE id = ? AND status = 'pending'`, [reason, String(meta.ip || "").slice(0, 64), String(meta.ua || "").slice(0, 512), r.sign.id]);
	afterSigned(r, null, reason).catch((e) => logging.error(e));
	return { ok: true };
}

/** Клієнт відкрив сторінку документа (до підпису): лічильник; перше відкриття — історія, сповіщення, автоматизації */
async function viewed(r) {
	if (!r || r.sign.status !== "pending") return;
	const [u] = await pool.query(`UPDATE ${T} SET views = views + 1, date_viewed = COALESCE(date_viewed, NOW()) WHERE id = ?`, [r.sign.id]);
	if (!u.affectedRows || r.sign.date_viewed) return;
	const e = documents.ENTITIES[r.doc.entity];
	if (e) await e.log(pool, r.doc.id_entity, null, "document_viewed", { id_document: r.doc.id, type: r.doc.type, number: r.doc.number }, "client");
	await notifyManager(r, "viewed", "");
	if (r.doc.entity === "deal") require("../automation/engine").emit("deals", "document_viewed", r.doc.id_entity, { doc_type: r.doc.type });
}

async function notifyManager(r, kind, message) {
	const table = r.doc.entity === "deal" ? "deals" : "orders";
	const [[x]] = await pool.query(`SELECT id_user FROM \`${P}${table}\` WHERE id = ?`, [r.doc.id_entity]).catch(() => [[null]]);
	const audience = x && x.id_user ? { user: x.id_user } : r.sign.id_user ? { user: r.sign.id_user } : null;
	if (!audience) return;
	const i18n = require("../../config/i18n/i18n");
	const locale = process.env.APP_LOCALE || "uk";
	await require("../notifications/index").notify({
		type: "documents." + kind,
		audience,
		channels: ["inapp", "webpush"],
		key: `documents_${kind}_${r.doc.id}`,
		payload: {
			title: i18n.__({ phrase: "documents.sign.n_" + kind, locale }, { number: r.doc.number }),
			message: message || "",
			url: `/${table}/${r.doc.id_entity}/`,
			at: new Date().toISOString(),
		},
	});
}

/** Історія замовлення / угоди й сповіщення відповідальному */
async function afterSigned(r, name, reason) {
	const signed = name !== null;
	const e = documents.ENTITIES[r.doc.entity];
	if (e) await e.log(pool, r.doc.id_entity, null, signed ? "document_signed" : "document_declined", { id_document: r.doc.id, type: r.doc.type, number: r.doc.number, signer: name, reason: reason || null }, "client");
	if (r.doc.entity === "deal") require("../automation/engine").emit("deals", signed ? "document_signed" : "document_declined", r.doc.id_entity, { doc_type: r.doc.type });
	await notifyManager(r, signed ? "signed" : "declined", signed ? name : reason || "");
}

module.exports = { ensureSchema, linkFor, stateOf, byToken, signedHtml, sign, decline, viewed, urlOf };
