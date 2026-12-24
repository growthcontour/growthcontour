"use strict";

/**
 * Сховище доступів проєкту: логіни, паролі, ключі API, адреси серверів.
 * Секрет шифрується AES-256-GCM ключем APP_ENCRYPTION_KEY (helpers/crypto.js) і не віддається у списку —
 * лише окремим запитом "показати" / "скопіювати", який пишеться в журнал доступу (хто, коли, IP).
 * Створення, зміна і видалення теж у журналі. Таблиця не входить у повний журнал змін (там був би секрет).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const cryptoHelper = require("../../helpers/crypto");

const P = config.get("configDatabase").prefix;
const TB = { v: `\`${P}projects_vault\``, l: `\`${P}projects_vault_log\`` };
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const userName = `NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '')`;

async function log(idProject, idItem, me, action, ip) {
	await pool.query(`INSERT INTO ${TB.l} (id_item, id_project, id_user, action, ip, date_add) VALUES (?, ?, ?, ?, ?, NOW())`, [idItem, idProject, me || null, action, String(ip || "").slice(0, 45) || null]);
}

async function list(idProject) {
	const [rows] = await pool.query(
		`SELECT v.id, v.title, v.url, v.login, v.note, v.secret_cipher IS NOT NULL AS has_secret, v.date_edit, ${userName} AS author
		   FROM ${TB.v} v LEFT JOIN \`${P}users\` u ON u.id = v.id_user_add WHERE v.id_project = ? AND v.deleted_at IS NULL ORDER BY v.title`,
		[idProject]
	);
	return rows.map((r) => ({ ...r, has_secret: !!r.has_secret }));
}

async function itemOf(idProject, id) {
	const [[x]] = await pool.query(`SELECT * FROM ${TB.v} WHERE id = ? AND id_project = ? AND deleted_at IS NULL`, [id, idProject]);
	if (!x) throw httpErr(404, "projects.e.not_found");
	return x;
}

/** Секрет змінюється лише якщо передано поле secret (порожній рядок — прибрати) */
async function save(idProject, b, me, ip) {
	const title = String(b.title || "").trim().slice(0, 255);
	if (!title) throw httpErr(400, "projects.e.title");
	const row = {
		title,
		url: String(b.url || "").trim().slice(0, 500) || null,
		login: String(b.login || "").trim().slice(0, 255) || null,
		note: String(b.note || "").trim().slice(0, 1000) || null,
	};
	if (b.secret !== undefined && b.secret !== null) {
		const enc = cryptoHelper.encrypt(String(b.secret).slice(0, 4000));
		Object.assign(row, { secret_cipher: enc.cipher, secret_iv: enc.iv, secret_tag: enc.tag });
	}
	if (b.id) {
		await itemOf(idProject, b.id);
		await pool.query(`UPDATE ${TB.v} SET ?, date_edit = NOW() WHERE id = ?`, [row, b.id]);
		await log(idProject, b.id, me, "update", ip);
		return { ok: true, id: b.id };
	}
	const [r] = await pool.query(`INSERT INTO ${TB.v} SET ?, id_project = ?, id_user_add = ?, date_add = NOW(), date_edit = NOW()`, [row, idProject, me]);
	await log(idProject, r.insertId, me, "create", ip);
	return { ok: true, id: r.insertId };
}

/** Показати / скопіювати секрет — із записом у журнал */
async function reveal(idProject, id, me, ip, action) {
	const x = await itemOf(idProject, id);
	await log(idProject, id, me, action === "copy" ? "copy" : "view", ip);
	return { ok: true, secret: cryptoHelper.decrypt(x.secret_cipher, x.secret_iv, x.secret_tag) };
}

async function remove(idProject, id, me, ip) {
	await itemOf(idProject, id);
	// Секрет стирається одразу, запис лишається для журналу
	await pool.query(`UPDATE ${TB.v} SET deleted_at = NOW(), secret_cipher = NULL, secret_iv = NULL, secret_tag = NULL WHERE id = ?`, [id]);
	await log(idProject, id, me, "delete", ip);
	return { ok: true };
}

async function journal(idProject) {
	const [rows] = await pool.query(
		`SELECT l.id, l.id_item, v.title, l.action, l.ip, l.date_add, ${userName} AS user_name
		   FROM ${TB.l} l LEFT JOIN ${TB.v} v ON v.id = l.id_item LEFT JOIN \`${P}users\` u ON u.id = l.id_user
		  WHERE l.id_project = ? ORDER BY l.id DESC LIMIT 300`,
		[idProject]
	);
	return rows;
}

module.exports = { list, save, reveal, remove, journal };
