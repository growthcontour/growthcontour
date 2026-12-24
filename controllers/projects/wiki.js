"use strict";

/**
 * Вікі проєкту: дерево сторінок у Markdown (ТЗ, домовленості, інструкції). Кожне збереження — версія;
 * будь-яку версію можна переглянути і відновити. Текст не перетворюється на HTML на сервері —
 * браузер показує його через безпечний перетворювач (екранування HTML до розмітки).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const TB = { w: `\`${P}projects_wiki\``, v: `\`${P}projects_wiki_versions\`` };
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const userName = `NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '')`;

async function tree(idProject) {
	const [rows] = await pool.query(`SELECT id, id_parent, title, sort_order, date_edit FROM ${TB.w} WHERE id_project = ? AND deleted_at IS NULL ORDER BY sort_order, title`, [idProject]);
	return rows;
}

async function page(idProject, id) {
	const [[p]] = await pool.query(
		`SELECT w.id, w.id_parent, w.title, w.body, w.date_edit, w.id_user_edit, ${userName} AS editor
		   FROM ${TB.w} w LEFT JOIN \`${P}users\` u ON u.id = w.id_user_edit WHERE w.id = ? AND w.id_project = ? AND w.deleted_at IS NULL`,
		[id, idProject]
	);
	if (!p) throw httpErr(404, "projects.e.not_found");
	return p;
}

async function checkParent(idProject, id, idParent) {
	if (!idParent) return null;
	if (idParent === id) throw httpErr(400, "projects.e.parent");
	// Без циклів: батько не може бути нащадком сторінки
	let cur = idParent;
	for (let i = 0; i < 50 && cur; i++) {
		const [[x]] = await pool.query(`SELECT id, id_parent FROM ${TB.w} WHERE id = ? AND id_project = ? AND deleted_at IS NULL`, [cur, idProject]);
		if (!x) throw httpErr(400, "projects.e.parent");
		if (id && x.id_parent === id) throw httpErr(400, "projects.e.parent");
		cur = x.id_parent;
	}
	return idParent;
}

async function save(idProject, b, me) {
	const title = String(b.title || "").trim().slice(0, 255);
	if (!title) throw httpErr(400, "projects.e.title");
	const body = String(b.body || "").slice(0, 1000000);
	const id = parseInt(b.id, 10) || null;
	const idParent = await checkParent(idProject, id, parseInt(b.id_parent, 10) || null);
	if (id) {
		const cur = await page(idProject, id);
		if (cur.title === title && (cur.body || "") === body && (cur.id_parent || null) === idParent) return { ok: true, id };
		await pool.query(`UPDATE ${TB.w} SET title = ?, body = ?, id_parent = ?, id_user_edit = ?, date_edit = NOW() WHERE id = ?`, [title, body, idParent, me, id]);
		await pool.query(`INSERT INTO ${TB.v} (id_page, title, body, id_user, date_add) VALUES (?, ?, ?, ?, NOW())`, [id, title, body, me]);
		return { ok: true, id };
	}
	const [[mx]] = await pool.query(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM ${TB.w} WHERE id_project = ? AND id_parent <=> ?`, [idProject, idParent]);
	const [r] = await pool.query(`INSERT INTO ${TB.w} (id_project, id_parent, title, body, sort_order, id_user_edit, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW())`, [
		idProject,
		idParent,
		title,
		body,
		mx.n,
		me,
	]);
	await pool.query(`INSERT INTO ${TB.v} (id_page, title, body, id_user, date_add) VALUES (?, ?, ?, ?, NOW())`, [r.insertId, title, body, me]);
	return { ok: true, id: r.insertId };
}

/** Видалення сторінки разом із підсторінками (м'яке) */
async function remove(idProject, id) {
	await page(idProject, id);
	const all = await tree(idProject);
	const ids = [id];
	for (let i = 0; i < ids.length; i++) for (const x of all) if (x.id_parent === ids[i]) ids.push(x.id);
	await pool.query(`UPDATE ${TB.w} SET deleted_at = NOW() WHERE id IN (?)`, [ids]);
	return { ok: true };
}

async function versions(idProject, id) {
	await page(idProject, id);
	const [rows] = await pool.query(`SELECT v.id, v.title, v.date_add, ${userName} AS user_name, CHAR_LENGTH(v.body) AS size FROM ${TB.v} v LEFT JOIN \`${P}users\` u ON u.id = v.id_user WHERE v.id_page = ? ORDER BY v.id DESC LIMIT 200`, [id]);
	return rows;
}

async function version(idProject, id, idVersion) {
	await page(idProject, id);
	const [[v]] = await pool.query(`SELECT id, title, body, date_add FROM ${TB.v} WHERE id = ? AND id_page = ?`, [idVersion, id]);
	if (!v) throw httpErr(404, "projects.e.not_found");
	return v;
}

async function restore(idProject, id, idVersion, me) {
	const v = await version(idProject, id, idVersion);
	const cur = await page(idProject, id);
	return save(idProject, { id, title: v.title, body: v.body, id_parent: cur.id_parent }, me);
}

module.exports = { tree, page, save, remove, versions, version, restore };
