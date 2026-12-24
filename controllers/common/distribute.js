"use strict";

/**
 * Вибір відповідального серед кандидатів (учасників групи) — спільний для розподілу лідів і угод.
 *
 *   pick(candidates, { mode, schedule, idLang, load, last })
 *     candidates — id активних користувачів (порядок не важливий);
 *     schedule   — лише ті, у кого зараз робочий час за графіком і святами офісу
 *                  (без офісу чи графіка — вважаємо, що працює);
 *     idLang     — мова клієнта (languages.id): лише ті, хто нею спілкується (users_languages);
 *     mode       — "least_loaded": найменше відкритих записів (load: async ids → Map id → кількість);
 *                  інше — по черзі: той, кому найдавніше призначали (last: async ids → Map id → мітка, 0 — ще не призначали).
 *   Фільтри м'які: якщо після фільтра не лишилось нікого, береться попередній список —
 *   запис усе одно отримує відповідального (його побачать, щойно хтось вийде на роботу).
 *   Повертає { id, by: { schedule: bool, language: bool } } або null.
 */

const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;

/** Мови спілкування користувачів: Map id_user → Set id_lang */
async function languagesOf(ids) {
	const out = new Map();
	if (!ids.length) return out;
	const [rows] = await pool.query(`SELECT id_user, id_lang FROM \`${P}users_languages\` WHERE id_user IN (?)`, [ids]);
	rows.forEach((r) => {
		if (!out.has(r.id_user)) out.set(r.id_user, new Set());
		out.get(r.id_user).add(Number(r.id_lang));
	});
	return out;
}

async function working(ids) {
	const people = require("../company/people");
	const res = [];
	for (const id of ids) {
		const ctx = await people.context(id).catch(() => null);
		if (people.isWorkingAt(ctx) !== false) res.push(id);
	}
	return res;
}

async function pick(candidates, o = {}) {
	let list = [...new Set((candidates || []).map(Number).filter((x) => x > 0))];
	if (!list.length) return null;
	const by = { schedule: false, language: false };
	if (o.schedule) {
		const w = await working(list);
		if (w.length) {
			by.schedule = w.length < list.length;
			list = w;
		}
	}
	const idLang = Number(o.idLang) || 0;
	if (idLang) {
		const langs = await languagesOf(list);
		const speak = list.filter((id) => langs.has(id) && langs.get(id).has(idLang));
		if (speak.length) {
			by.language = true;
			list = speak;
		}
	}
	if (o.mode === "least_loaded" && o.load) {
		const load = await o.load(list);
		list.sort((a, b) => (load.get(a) || 0) - (load.get(b) || 0) || a - b);
	} else if (o.last) {
		const last = await o.last(list);
		list.sort((a, b) => (last.get(a) || 0) - (last.get(b) || 0) || a - b);
	} else list.sort((a, b) => a - b);
	return { id: list[0], by };
}

/** Мови спілкування користувача (id мов) */
async function getLanguages(idUser) {
	const [rows] = await pool.query(`SELECT id_lang FROM \`${P}users_languages\` WHERE id_user = ? ORDER BY id_lang`, [idUser]);
	return rows.map((r) => Number(r.id_lang));
}

async function setLanguages(idUser, ids) {
	const clean = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 50);
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(`DELETE FROM \`${P}users_languages\` WHERE id_user = ?`, [idUser]);
		if (clean.length) {
			const [ok] = await conn.query(`SELECT id FROM \`${P}languages\` WHERE id IN (?)`, [clean]);
			if (ok.length) await conn.query(`INSERT INTO \`${P}users_languages\` (id_user, id_lang) VALUES ?`, [ok.map((r) => [idUser, r.id])]);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

module.exports = { pick, getLanguages, setLanguages, languagesOf };
