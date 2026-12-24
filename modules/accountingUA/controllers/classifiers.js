"use strict";

/**
 * Класифікатори України (пакет accountingUA, етап UA1): КВЕД, КСПОВО, УКТ ЗЕД, ДКПП, КАТОТТГ, бюджетні рахунки,
 * КОПФГ (організаційно-правові форми, ДК 002:2004). КВЕД і КОПФГ — довідники картки організації ядра
 * (organizations.registerLookup: пошук і перевірка кодів видів діяльності й ОПФ для організацій країни UA).
 *
 *   <prefix>ua_classifiers       — записи: класифікатор, код, назва, батьківський код, додаткові поля (json)
 *   <prefix>ua_classifiers_meta  — останній імпорт: кількість записів, файл, дата, автор
 *
 * Дані великі й змінюються державними органами, тому не вшиваються в пакет: файл (CSV / TXT з роздільником) береться
 * з офіційного джерела і завантажується на сторінці модуля. Браузер розбирає файл і надсилає записи частинами;
 * перша частина замінює класифікатор повністю.
 */
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");

const P = config.get("configDatabase").prefix;
const T = { c: `\`${P}ua_classifiers\``, m: `\`${P}ua_classifiers_meta\`` };
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });

/** Класифікатори і офіційні джерела файлів */
const CLASSIFIERS = {
	kved: { source: "https://kved.ukrstat.gov.ua/" },
	kspovo: { source: "https://zakon.rada.gov.ua/rada/show/v0377458-04" },
	uktzed: { source: "https://customs.gov.ua/" },
	dkpp: { source: "https://zakon.rada.gov.ua/rada/show/vb457609-10" },
	katottg: { source: "https://mtd.gov.ua/" },
	budget_accounts: { source: "https://tax.gov.ua/dovidniki--reestri--perelik/rahunki-dlya-zarahuvannya-koshtiv/" },
	kopfg: { source: "https://ukrstat.gov.ua/klasf/nac_kls/op_dk002_2016.htm" },
};
const CHUNK_MAX = 5000;

async function list() {
	const [counts] = await pool.query(`SELECT classifier, COUNT(*) AS n FROM ${T.c} GROUP BY classifier`);
	const [meta] = await pool.query(`SELECT m.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user FROM ${T.m} m LEFT JOIN \`${P}users\` u ON u.id = m.id_user`);
	const n = new Map(counts.map((r) => [r.classifier, Number(r.n)]));
	const m = new Map(meta.map((r) => [r.classifier, r]));
	return Object.entries(CLASSIFIERS).map(([code, c]) => ({ code, source: c.source, rows: n.get(code) || 0, file: (m.get(code) || {}).file_name || "", date_import: (m.get(code) || {}).date_import || null, user: (m.get(code) || {}).user || "" }));
}

/** Частина імпорту: { classifier, rows: [{ code, name, parent?, extra? }], first, last, file } */
async function importChunk(b, idUser) {
	const cl = String(b.classifier || "");
	if (!CLASSIFIERS[cl]) throw httpErr(400, "modules.accountingUA.e.classifier");
	const rows = Array.isArray(b.rows) ? b.rows : [];
	if (rows.length > CHUNK_MAX) throw httpErr(400, "modules.accountingUA.e.chunk", { n: CHUNK_MAX });
	const values = [];
	for (const r of rows) {
		const code = String(r.code == null ? "" : r.code).trim().slice(0, 64);
		const name = String(r.name == null ? "" : r.name).trim().slice(0, 1000);
		if (!code || !name) continue;
		const parent = r.parent ? String(r.parent).trim().slice(0, 64) : null;
		const extra = r.extra && typeof r.extra === "object" ? JSON.stringify(r.extra).slice(0, 4000) : null;
		values.push([cl, code, name, parent, extra]);
	}
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		if (b.first) await conn.query(`DELETE FROM ${T.c} WHERE classifier = ?`, [cl]);
		if (values.length)
			await conn.query(`INSERT INTO ${T.c} (classifier, code, name, parent_code, extra) VALUES ? ON DUPLICATE KEY UPDATE name = VALUES(name), parent_code = VALUES(parent_code), extra = VALUES(extra)`, [values]);
		if (b.first || b.last) loaded.delete(cl);
		if (b.last) {
			const [[c]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.c} WHERE classifier = ?`, [cl]);
			await conn.query(
				`INSERT INTO ${T.m} (classifier, rows_count, file_name, date_import, id_user) VALUES (?, ?, ?, NOW(), ?)
				 ON DUPLICATE KEY UPDATE rows_count = VALUES(rows_count), file_name = VALUES(file_name), date_import = NOW(), id_user = VALUES(id_user)`,
				[cl, Number(c.n), String(b.file || "").slice(0, 255) || null, idUser]
			);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { saved: values.length, skipped: rows.length - values.length };
}

/** Пошук: за кодом (початок) або назвою */
async function search(cl, q, limit = 50) {
	if (!CLASSIFIERS[cl]) throw httpErr(400, "modules.accountingUA.e.classifier");
	const s = String(q || "").trim().slice(0, 100);
	if (!s) return { rows: [] };
	const [rows] = await pool.query(`SELECT code, name, parent_code FROM ${T.c} WHERE classifier = ? AND (code LIKE ? OR name LIKE ?) ORDER BY code LIMIT ?`, [cl, `${s}%`, `%${s}%`, Math.min(200, Number(limit) || 50)]);
	return { rows };
}

/** Запис за кодом (для документів і звітів пакета) */
async function byCode(cl, code) {
	const [[r]] = await pool.query(`SELECT code, name, parent_code, extra FROM ${T.c} WHERE classifier = ? AND code = ?`, [cl, String(code || "")]);
	return r || null;
}

/** Чи завантажено класифікатор (кеш 5 хв; імпорт скидає) */
const loaded = new Map();
async function isLoaded(cl) {
	const hit = loaded.get(cl);
	if (hit && hit.at > Date.now() - 300000) return hit.v;
	const [[r]] = await pool.query(`SELECT 1 AS x FROM ${T.c} WHERE classifier = ? LIMIT 1`, [cl]);
	loaded.set(cl, { v: !!r, at: Date.now() });
	return !!r;
}

module.exports = { CLASSIFIERS, list, importChunk, search, byCode, isLoaded, resetLoaded: () => loaded.clear() };
