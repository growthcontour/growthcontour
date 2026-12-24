"use strict";

/**
 * Шаблони друкованих форм: власні шаблони стандартних документів і довільні форми (type "form").
 *   documents_templates           — чинний стан: назва, HTML, CSS, формат, мова, організація, де доступна форма
 *   documents_templates_versions  — кожне збереження; видані документи пам'ятають шаблон і його версію
 *
 * Для документа береться шаблон, що підходить за організацією і мовою; точніший збіг важливіший:
 * організація і мова → організація → мова → загальний. Немає власного — стандартний (defaults.js).
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const tpl = require("./template");
const defaults = require("./defaults");
const { FORMATS } = require("./formats");

const T = `\`${P}documents_templates\``;
const V = `\`${P}documents_templates_versions\``;
const KEEP = 100;
const ENTITIES = ["order", "deal"];
const httpErr = (status, message, params) => Object.assign(new Error(message), { status, params });

async function ensureTables() {
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T} (
	  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
	  \`type\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'invoice, delivery, act … form — довільна форма',
	  \`name\` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`html\` mediumtext COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'мова шаблонів controllers/documents/template.js',
	  \`css\` text COLLATE utf8mb4_unicode_ci,
	  \`format\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'a4' COMMENT 'controllers/documents/formats.js',
	  \`iso\` varchar(8) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'мова документа; NULL — будь-яка',
	  \`id_organization\` int unsigned DEFAULT NULL COMMENT 'NULL — будь-яка',
	  \`entity\` varchar(16) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'довільна форма: order, deal; NULL — обидва',
	  \`version\` int unsigned NOT NULL DEFAULT '1',
	  \`active\` tinyint(1) NOT NULL DEFAULT '1',
	  \`is_default\` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'перший серед однаково підхожих',
	  \`date_add\` datetime NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  KEY \`idx_type\` (\`type\`,\`is_default\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	const [cols] = await pool.query(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [`${P}documents_templates`]);
	const have = new Set(cols.map((x) => x.c));
	const column = async (name, ddl) => {
		if (!have.has(name)) await pool.query(`ALTER TABLE ${T} ADD COLUMN \`${name}\` ${ddl}`);
	};
	await column("format", "varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'a4' COMMENT 'controllers/documents/formats.js' AFTER `css`");
	await column("iso", "varchar(8) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'мова документа; NULL — будь-яка' AFTER `format`");
	await column("id_organization", "int unsigned DEFAULT NULL COMMENT 'NULL — будь-яка' AFTER `iso`");
	await column("entity", "varchar(16) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'довільна форма: order, deal; NULL — обидва' AFTER `id_organization`");
	await column("version", "int unsigned NOT NULL DEFAULT '1' AFTER `entity`");
	await column("active", "tinyint(1) NOT NULL DEFAULT '1' AFTER `version`");
	await pool.query(`CREATE TABLE IF NOT EXISTS ${V} (
	  \`id_template\` int unsigned NOT NULL,
	  \`version\` int unsigned NOT NULL,
	  \`name\` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`html\` mediumtext COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`css\` text COLLATE utf8mb4_unicode_ci,
	  \`format\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'a4',
	  \`id_user\` int unsigned DEFAULT NULL,
	  \`date_add\` datetime NOT NULL,
	  PRIMARY KEY (\`id_template\`,\`version\`),
	  CONSTRAINT \`fk_documents_templates_versions\` FOREIGN KEY (\`id_template\`) REFERENCES ${T} (\`id\`) ON DELETE CASCADE
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	// Шаблони, збережені до появи версій, — перша версія
	await pool.query(`INSERT IGNORE INTO ${V} (id_template, version, name, html, css, format, id_user, date_add) SELECT t.id, t.version, t.name, t.html, t.css, t.format, NULL, t.date_edit FROM ${T} t WHERE NOT EXISTS (SELECT 1 FROM ${V} v WHERE v.id_template = t.id)`);
}

const full = (r) => ({ id: Number(r.id), type: r.type, name: r.name, html: r.html, css: r.css || defaults.cssFor(r.type), format: r.format || "a4", version: Number(r.version) || 1, entity: r.entity || null });
const standard = (type) => (defaults.TEMPLATES[type] ? { id: null, type, name: null, html: defaults.TEMPLATES[type], css: defaults.cssFor(type), format: defaults.formatFor(type), version: null, entity: null } : null);

const fits = (r, w) => (!r.iso || r.iso === w.iso) && (!r.id_organization || Number(r.id_organization) === Number(w.id_organization)) && (!r.entity || !w.entity || r.entity === w.entity);
const score = (r) => (r.id_organization ? 4 : 0) + (r.iso ? 2 : 0) + (Number(r.is_default) ? 1 : 0);
/** Найточніший шаблон з rows для { iso, id_organization, entity } */
const best = (rows, w) => rows.filter((r) => fits(r, w)).sort((a, b) => score(b) - score(a) || a.id - b.id)[0] || null;

/** Шаблон документа: where = { id, iso, id_organization, entity }; id — вибраний людиною */
async function pick(type, where = {}) {
	if (where.id) {
		const [[r]] = await pool.query(`SELECT * FROM ${T} WHERE id = ? AND type = ? AND active = 1`, [where.id, type]);
		if (!r || (r.entity && where.entity && r.entity !== where.entity)) throw httpErr(404, "documents.e.template");
		return full(r);
	}
	const [rows] = await pool.query(`SELECT * FROM ${T} WHERE type = ? AND active = 1`, [type]);
	const r = best(rows, where);
	const t = r ? full(r) : standard(type);
	if (!t) throw httpErr(404, "documents.e.template");
	return t;
}

/**
 * Пункти меню "Переглянути" / "Видати" для запису: стандартні типи — один пункт, а якщо підходить кілька власних шаблонів — кожен окремо;
 * довільні форми — кожна. [{ type, template, name }], name — null для стандартної назви типу
 */
async function menu(types, where) {
	const [rows] = await pool.query(`SELECT id, type, name, iso, id_organization, entity, is_default FROM ${T} WHERE active = 1`);
	return types.flatMap((type) => {
		const own = rows.filter((r) => r.type === type && fits(r, where)).sort((a, b) => score(b) - score(a) || a.id - b.id);
		if (type !== "form" && own.length < 2) return [{ type, template: null, name: null }];
		return own.map((r) => ({ type, template: Number(r.id), name: r.name === r.type ? null : r.name }));
	});
}

/* ═══ Налаштування ═══ */

async function list() {
	const [rows] = await pool.query(`SELECT id, type, name, format, iso, id_organization, entity, version, active, is_default, date_edit FROM ${T} ORDER BY type, is_default DESC, name, id`);
	return rows.map((r) => ({ ...r, id: Number(r.id), id_organization: r.id_organization ? Number(r.id_organization) : null, version: Number(r.version), active: Number(r.active) === 1, is_default: Number(r.is_default) === 1, name: r.name === r.type ? null : r.name }));
}

async function get(id) {
	const [[r]] = await pool.query(`SELECT * FROM ${T} WHERE id = ?`, [id]);
	if (!r) throw httpErr(404, "documents.e.template");
	return full(r);
}

function check(html, css) {
	if (!String(html || "").trim()) throw httpErr(400, "documents.e.empty");
	if (String(html).length > 500000 || String(css || "").length > 60000) throw httpErr(400, "documents.e.too_big");
	const err = tpl.validate(html);
	if (err) throw httpErr(400, "documents.e." + (err.code || "tpl"), { ...(err.params || {}), line: err.line });
}

/** Створити або змінити. Нова версія — лише коли змінився вигляд: HTML, CSS, формат або назва */
async function save(b, idUser) {
	const type = defaults.TYPES.includes(b.type) ? b.type : null;
	if (!type) throw httpErr(400, "documents.e.type");
	const name = String(b.name || "").trim().slice(0, 128) || (type === "form" ? "" : type);
	if (!name) throw httpErr(400, "documents.e.name");
	const html = String(b.html || "");
	const css = String(b.css || "") || null;
	check(html, css);
	const format = Object.prototype.hasOwnProperty.call(FORMATS, b.format) ? b.format : defaults.formatFor(type);
	const iso = /^[a-z]{2}$/.test(b.iso || "") ? b.iso : null;
	const idOrg = parseInt(b.id_organization, 10) || null;
	const entity = type === "form" && ENTITIES.includes(b.entity) ? b.entity : null;
	const flags = [b.active === false || b.active === 0 || b.active === "0" ? 0 : 1, b.is_default ? 1 : 0];
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		let id = parseInt(b.id, 10) || 0;
		let version = 1;
		if (id) {
			const [[cur]] = await conn.query(`SELECT * FROM ${T} WHERE id = ? AND type = ? FOR UPDATE`, [id, type]);
			if (!cur) throw httpErr(404, "documents.e.template");
			// Поки шаблон був відкритий, його змінив хтось інший
			if (b.version && Number(b.version) !== Number(cur.version)) throw httpErr(409, "documents.e.changed");
			const same = cur.html === html && (cur.css || null) === css && cur.format === format && cur.name === name;
			version = Number(cur.version) + (same ? 0 : 1);
			await conn.query(`UPDATE ${T} SET name = ?, html = ?, css = ?, format = ?, iso = ?, id_organization = ?, entity = ?, active = ?, is_default = ?, version = ?, date_edit = NOW() WHERE id = ?`, [name, html, css, format, iso, idOrg, entity, ...flags, version, id]);
			if (same) version = 0;
		} else {
			const [r] = await conn.query(`INSERT INTO ${T} (type, name, html, css, format, iso, id_organization, entity, active, is_default, version, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW())`, [type, name, html, css, format, iso, idOrg, entity, ...flags]);
			id = r.insertId;
		}
		if (version) {
			await conn.query(`INSERT INTO ${V} (id_template, version, name, html, css, format, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`, [id, version, name, html, css, format, idUser || null]);
			await conn.query(`DELETE FROM ${V} WHERE id_template = ? AND version <= ?`, [id, version - KEEP]);
		}
		await conn.commit();
		return { id: Number(id), saved: !!version };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/** Видалити шаблон з історією версій; видані документи зберігають свій вигляд */
async function remove(id) {
	const [r] = await pool.query(`DELETE FROM ${T} WHERE id = ?`, [id]);
	if (!r.affectedRows) throw httpErr(404, "documents.e.template");
}

async function versions(id) {
	const [rows] = await pool.query(
		`SELECT v.version, v.name, v.format, v.date_add, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name, (SELECT COUNT(*) FROM \`${P}documents\` d WHERE d.id_template = v.id_template AND d.template_version = v.version) AS docs
		   FROM ${V} v LEFT JOIN \`${P}users\` u ON u.id = v.id_user WHERE v.id_template = ? ORDER BY v.version DESC`,
		[id]
	);
	return rows.map((r) => ({ ...r, version: Number(r.version), docs: Number(r.docs) }));
}
async function version(id, n) {
	const [[r]] = await pool.query(`SELECT v.*, t.type FROM ${V} v JOIN ${T} t ON t.id = v.id_template WHERE v.id_template = ? AND v.version = ?`, [id, n]);
	if (!r) throw httpErr(404, "documents.e.template");
	return { html: r.html, css: r.css || defaults.cssFor(r.type), format: r.format, name: r.name === r.type ? null : r.name, version: Number(r.version) };
}

module.exports = { ensureTables, pick, menu, list, get, save, remove, versions, version, check, best, FORMATS: Object.keys(FORMATS) };
