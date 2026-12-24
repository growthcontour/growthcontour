"use strict";

/**
 * Додаткові поля замовлень, лідів, товарів, клієнтів, угод, договорів і проєктів. Перенесення старих полів клієнтів і угод — migrate.js.
 * Типи, перевірка введеного й формули — types.js; посилання на записи — links.js; файли — files.js; доступ до запису — access.js.
 *
 * Таблиці (створюються самі, ensureSchema):
 *   custom_fields               — опис поля: сутність, код, тип, обов'язковість, показ у списку, порядок
 *   custom_fields_lang          — назва й підказка кожною мовою
 *   custom_fields_options       — варіанти для select / multiselect (+ _lang)
 *   custom_fields_values        — значення: сутність + id запису + поле
 *   custom_fields_files         — файли полів (files.js)
 * Право: settings.fields (налаштування). Значення змінюються з правом редагування самого запису.
 * Поле, обмежене ролями (settings.view_groups), не показується іншим у картці й списку, не бере участі в пошуку й фільтрі, а в історії
 * запису замість значення — "•••". Автоматизації, вебхуки й шаблони документів бачать усі поля; API — поля користувача, якому належить токен.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const logging = require("../../logging/logging");
const types = require("./types");
const links = require("./links");
const files = require("./files");
const access = require("./access");

const { TYPES, httpErr, parseJson, valueOf, textOf, isEmpty } = types;

const T = {
	defs: `\`${P}custom_fields\``,
	defsLang: `\`${P}custom_fields_lang\``,
	opts: `\`${P}custom_fields_options\``,
	optsLang: `\`${P}custom_fields_options_lang\``,
	vals: `\`${P}custom_fields_values\``,
};
// Сутність → таблиця записів (перевірка існування)
const ENTITIES = { order: "orders", lead: "leads", product: "products", contract: "contracts", project: "projects", client: "clients", deal: "deals" };
// Поле може стосуватися лише частини записів (settings.scope): виду клієнта, воронки угоди
const SCOPES = { client: "kind", deal: "id_pipeline" };
const PAGE_NAMES = { uk: "Додаткові поля", en: "Custom fields", de: "Zusatzfelder", es: "Campos personalizados", fr: "Champs personnalisés", it: "Campi personalizzati", pl: "Pola dodatkowe", pt: "Campos personalizados", nl: "Extra velden", ja: "カスタムフィールド", ko: "사용자 정의 필드", zh: "自定义字段" };

const HIDDEN = "•••";
const today = () => {
	const d = new Date();
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
function entityOf(entity) {
	if (!Object.prototype.hasOwnProperty.call(ENTITIES, entity)) throw httpErr(400, "fields.e.entity");
	return entity;
}

/* ─── Схема ─── */

let ready = null;
function ensureSchema() {
	if (!ready) ready = createSchema().catch((e) => ((ready = null), Promise.reject(e)));
	return ready;
}
async function createSchema() {
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.defs} (
	  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
	  \`entity\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'order, lead, product, contract, project, client, deal',
	  \`code\` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'ключ для API, автоматизацій і шаблонів',
	  \`field_type\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'text',
	  \`is_required\` tinyint(1) NOT NULL DEFAULT '0',
	  \`show_in_list\` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'колонка в списку',
	  \`searchable\` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'шукати в рядку пошуку списку',
	  \`restricted\` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'бачать не всі групи (settings.view_groups)',
	  \`settings\` json DEFAULT NULL COMMENT 'властивості типу, умови, ролі, строк дії (types.js)',
	  \`sort\` int NOT NULL DEFAULT '0',
	  \`active\` tinyint(1) NOT NULL DEFAULT '1',
	  \`date_add\` datetime NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  UNIQUE KEY \`uq_entity_code\` (\`entity\`,\`code\`),
	  KEY \`idx_entity\` (\`entity\`,\`active\`,\`sort\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.defsLang} (
	  \`id_field\` int unsigned NOT NULL,
	  \`id_lang\` int NOT NULL,
	  \`name\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`placeholder\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
	  \`hint\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'пояснення під полем',
	  PRIMARY KEY (\`id_field\`,\`id_lang\`),
	  CONSTRAINT \`fk_custom_fields_lang\` FOREIGN KEY (\`id_field\`) REFERENCES ${T.defs} (\`id\`) ON DELETE CASCADE
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.opts} (
	  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
	  \`id_field\` int unsigned NOT NULL,
	  \`color\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '#6c757d',
	  \`sort\` int NOT NULL DEFAULT '0',
	  \`active\` tinyint(1) NOT NULL DEFAULT '1',
	  PRIMARY KEY (\`id\`),
	  KEY \`idx_field\` (\`id_field\`),
	  CONSTRAINT \`fk_custom_fields_options\` FOREIGN KEY (\`id_field\`) REFERENCES ${T.defs} (\`id\`) ON DELETE CASCADE
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.optsLang} (
	  \`id_option\` int unsigned NOT NULL,
	  \`id_lang\` int NOT NULL,
	  \`name\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
	  PRIMARY KEY (\`id_option\`,\`id_lang\`),
	  CONSTRAINT \`fk_custom_fields_options_lang\` FOREIGN KEY (\`id_option\`) REFERENCES ${T.opts} (\`id\`) ON DELETE CASCADE
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.vals} (
	  \`entity\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`id_entity\` bigint unsigned NOT NULL,
	  \`id_field\` int unsigned NOT NULL,
	  \`value_text\` text COLLATE utf8mb4_unicode_ci,
	  \`value_number\` decimal(20,6) DEFAULT NULL,
	  \`value_date\` date DEFAULT NULL,
	  \`id_option\` int unsigned DEFAULT NULL,
	  \`value_json\` json DEFAULT NULL COMMENT 'multiselect, file, image, table, address',
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`entity\`,\`id_entity\`,\`id_field\`),
	  KEY \`idx_field_option\` (\`id_field\`,\`id_option\`),
	  KEY \`idx_field_number\` (\`id_field\`,\`value_number\`),
	  KEY \`idx_field_date\` (\`id_field\`,\`value_date\`),
	  CONSTRAINT \`fk_custom_fields_values\` FOREIGN KEY (\`id_field\`) REFERENCES ${T.defs} (\`id\`) ON DELETE CASCADE
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

	// Таблиці старших версій: нові колонки
	const [cols] = await pool.query(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?, ?)`, [`${P}custom_fields`, `${P}custom_fields_lang`]);
	const have = new Set(cols.map((x) => `${x.t}.${x.c}`));
	const column = async (table, name, ddl) => {
		if (!have.has(`${P}${table}.${name}`)) await pool.query(`ALTER TABLE \`${P}${table}\` ADD COLUMN \`${name}\` ${ddl}`);
	};
	await column("custom_fields", "searchable", "tinyint(1) NOT NULL DEFAULT '0' COMMENT 'шукати в рядку пошуку списку' AFTER `show_in_list`");
	await column("custom_fields", "restricted", "tinyint(1) NOT NULL DEFAULT '0' COMMENT 'бачать не всі групи (settings.view_groups)' AFTER `searchable`");
	await column("custom_fields", "settings", "json DEFAULT NULL COMMENT 'властивості типу, умови, ролі, строк дії (types.js)' AFTER `restricted`");
	await column("custom_fields_lang", "hint", "varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'пояснення під полем'");
	await files.ensureTable();
	await require("./migrate").run();

	// Право "Налаштування → Додаткові поля"
	const PG = `\`${P}users_permissions_pages\``;
	let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings.fields'`);
	if (page) return;
	const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings'`);
	await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES ('settings.fields', ?, 36)`, [parent ? parent.id : null]);
	[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings.fields'`);
	if (!page) return;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
	await pool.query(
		`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) SELECT g.id, ?, 1, 1, 1, 1 FROM \`${P}users_groups\` g WHERE g.id = 1`,
		[page.id]
	);
	try {
		require("../authorization/authorization").invalidatePermissions();
	} catch {
		// кеш прав оновиться сам
	}
	logging.info({ module: "fields" }, "custom fields tables and permission page created");
}

/* ─── Опис полів ─── */

async function languages() {
	const [rows] = await pool.query(`SELECT id, iso, name, native_name, is_default FROM \`${P}languages\` WHERE active = 1 ORDER BY is_default DESC, sort, id`);
	return rows.map((l) => ({ id: Number(l.id), iso: l.iso, name: l.native_name || l.name || l.iso, is_default: Number(l.is_default) === 1 }));
}

/** Повний опис (для налаштувань): назви всіма мовами, варіанти з перекладами */
async function defsFull(entity, { activeOnly } = {}) {
	entityOf(entity);
	await ensureSchema();
	const [defs] = await pool.query(`SELECT * FROM ${T.defs} WHERE entity = ? ${activeOnly ? "AND active = 1" : ""} ORDER BY sort, id`, [entity]);
	if (!defs.length) return [];
	const ids = defs.map((d) => d.id);
	const [dl] = await pool.query(`SELECT * FROM ${T.defsLang} WHERE id_field IN (?)`, [ids]);
	const [opts] = await pool.query(`SELECT * FROM ${T.opts} WHERE id_field IN (?) ORDER BY sort, id`, [ids]);
	const [ol] = opts.length ? await pool.query(`SELECT * FROM ${T.optsLang} WHERE id_option IN (?)`, [opts.map((o) => o.id)]) : [[]];
	return defs.map((d) => ({
		id: Number(d.id),
		entity: d.entity,
		code: d.code,
		type: d.field_type,
		required: Number(d.is_required) === 1,
		show_in_list: Number(d.show_in_list) === 1,
		searchable: Number(d.searchable) === 1,
		restricted: Number(d.restricted) === 1,
		settings: parseJson(d.settings) || {},
		active: Number(d.active) === 1,
		sort: Number(d.sort),
		i18n: Object.fromEntries(dl.filter((x) => x.id_field === d.id).map((x) => [x.id_lang, { name: x.name, placeholder: x.placeholder || "", hint: x.hint || "" }])),
		options: opts
			.filter((o) => o.id_field === d.id)
			.map((o) => ({ id: Number(o.id), color: o.color, active: Number(o.active) === 1, i18n: Object.fromEntries(ol.filter((x) => x.id_option === o.id).map((x) => [x.id_lang, x.name])) })),
	}));
}

const pick = (map, idLang, defLang) => (map && (map[idLang] || map[defLang] || Object.values(map).find(Boolean))) || "";

/** Поля сутності мовою користувача (для карток і списків). req — лише ті, що дозволені його групам, з позначкою can_edit */
async function defs(entity, idLang, { activeOnly = true, req = null } = {}) {
	let full = await defsFull(entity, { activeOnly });
	const groups = req ? await access.groupsOf(req) : null;
	if (groups) full = full.filter((d) => access.inGroups(d.settings.view_groups, groups));
	const def = (await languages()).find((l) => l.is_default);
	const dl = def ? def.id : null;
	return full.map((d) => {
		const tr = d.i18n[idLang] || d.i18n[dl] || Object.values(d.i18n)[0] || {};
		return {
			id: d.id,
			code: d.code,
			type: d.type,
			required: d.required,
			show_in_list: d.show_in_list,
			searchable: d.searchable,
			restricted: d.restricted,
			can_edit: d.type !== "formula" && (!groups || access.inGroups(d.settings.edit_groups, groups)),
			settings: d.type === "table" ? { ...d.settings, columns: d.settings.columns.map((c) => ({ ...c, name: pick(c.i18n, idLang, dl) || c.code })) } : d.settings,
			hint: tr.hint || "",
			name: tr.name || d.code,
			placeholder: tr.placeholder || "",
			options: d.options.map((o) => ({ id: o.id, color: o.color, active: o.active, name: pick(o.i18n, idLang, dl) })),
		};
	});
}

/** Створити / змінити поле. body { id?, code, type, required, show_in_list, searchable, active, settings, i18n: { idLang: { name, placeholder, hint } }, options: [{ id?, color, active, i18n: { idLang: name } }] } */
async function saveDef(entity, body) {
	entityOf(entity);
	await ensureSchema();
	const b = body || {};
	const id = parseInt(b.id, 10) || 0;
	const code = String(b.code || "").trim().toLowerCase();
	if (!types.CODE_RE.test(code)) throw httpErr(400, "fields.e.code");
	const type = TYPES.includes(b.type) ? b.type : null;
	if (!type) throw httpErr(400, "fields.e.type");
	const langs = await languages();
	const i18n = b.i18n && typeof b.i18n === "object" ? b.i18n : {};
	const names = langs.map((l) => ({ id: l.id, name: String((i18n[l.id] && i18n[l.id].name) || "").trim().slice(0, 255), placeholder: String((i18n[l.id] && i18n[l.id].placeholder) || "").trim().slice(0, 255), hint: String((i18n[l.id] && i18n[l.id].hint) || "").trim().slice(0, 500) }));
	if (!names.some((n) => n.name)) throw httpErr(400, "fields.e.name");
	const withOptions = type === "select" || type === "multiselect";
	const options = withOptions ? (Array.isArray(b.options) ? b.options : []).slice(0, 200) : [];
	if (withOptions && !options.some((o) => o && o.i18n && Object.values(o.i18n).some((v) => String(v || "").trim()))) throw httpErr(400, "fields.e.options");
	const others = (await defsFull(entity)).filter((f) => f.id !== id);
	const settings = types.normSettings(type, b.settings, { code, others, scopes: await scopesOf(entity) });
	const restricted = (settings.view_groups || []).length ? 1 : 0;
	const before = id ? (await defsFull(entity)).find((f) => f.id === id) : null;
	// Код, на який посилаються формули чи умови інших полів, перейменувати не можна: вони б мовчки перестали працювати
	if (before && before.code !== code) {
		const by = usedBy(before.code, others);
		if (by) throw httpErr(409, "fields.e.code_used", { code: before.code, by: by.code });
	}
	const recompute = type === "formula" && (!before || before.type !== type || JSON.stringify(before.settings) !== JSON.stringify(settings));

	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[dup]] = await conn.query(`SELECT id FROM ${T.defs} WHERE entity = ? AND code = ? AND id <> ?`, [entity, code, id]);
		if (dup) throw httpErr(409, "fields.e.code_taken", { code });
		let idField = id;
		const flags = [b.required && type !== "formula" ? 1 : 0, b.show_in_list ? 1 : 0, b.searchable && !restricted ? 1 : 0, restricted, JSON.stringify(settings), b.active === false || b.active === 0 || b.active === "0" ? 0 : 1];
		if (id) {
			const [[cur]] = await conn.query(`SELECT id, field_type FROM ${T.defs} WHERE id = ? AND entity = ? FOR UPDATE`, [id, entity]);
			if (!cur) throw httpErr(404, "fields.e.not_found");
			// Тип змінювати можна лише між сумісними (значення зберігаються в різних колонках)
			if (types.groupOf(cur.field_type) !== types.groupOf(type)) {
				// Значення формули — похідні: їх можна прибрати й порахувати знову
				if (cur.field_type === "formula") await conn.query(`DELETE FROM ${T.vals} WHERE id_field = ?`, [id]);
				const [[used]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.vals} WHERE id_field = ?`, [id]);
				if (Number(used.n)) throw httpErr(409, "fields.e.type_change");
			}
			await conn.query(`UPDATE ${T.defs} SET code = ?, field_type = ?, is_required = ?, show_in_list = ?, searchable = ?, restricted = ?, settings = ?, active = ?, date_edit = NOW() WHERE id = ?`, [code, type, ...flags, id]);
		} else {
			const [[mx]] = await conn.query(`SELECT COALESCE(MAX(sort), 0) AS s FROM ${T.defs} WHERE entity = ?`, [entity]);
			const [ins] = await conn.query(
				`INSERT INTO ${T.defs} (entity, code, field_type, is_required, show_in_list, searchable, restricted, settings, active, sort, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
				[entity, code, type, ...flags, Number(mx.s) + 10]
			);
			idField = ins.insertId;
		}
		for (const n of names) {
			if (n.name) await conn.query(`INSERT INTO ${T.defsLang} (id_field, id_lang, name, placeholder, hint) VALUES (?, ?, ?, ?, ?) AS v ON DUPLICATE KEY UPDATE name = v.name, placeholder = v.placeholder, hint = v.hint`, [idField, n.id, n.name, n.placeholder || null, n.hint || null]);
			else await conn.query(`DELETE FROM ${T.defsLang} WHERE id_field = ? AND id_lang = ?`, [idField, n.id]);
		}
		if (withOptions) {
			const [cur] = await conn.query(`SELECT id FROM ${T.opts} WHERE id_field = ?`, [idField]);
			const keep = new Set();
			const preset = [];
			let sort = 0;
			for (const o of options) {
				const tr = (o && o.i18n) || {};
				if (!Object.values(tr).some((v) => String(v || "").trim())) continue;
				sort += 10;
				const color = /^#[0-9a-f]{6}$/i.test(o.color || "") ? o.color : "#6c757d";
				const active = o.active === false || o.active === 0 ? 0 : 1;
				let idOpt = parseInt(o.id, 10) || 0;
				if (idOpt && cur.some((c) => c.id === idOpt)) await conn.query(`UPDATE ${T.opts} SET color = ?, sort = ?, active = ? WHERE id = ?`, [color, sort, active, idOpt]);
				else idOpt = (await conn.query(`INSERT INTO ${T.opts} (id_field, color, sort, active) VALUES (?, ?, ?, ?)`, [idField, color, sort, active]))[0].insertId;
				keep.add(idOpt);
				if (o.is_default && active) preset.push(Number(idOpt));
				for (const l of langs) {
					const name = String(tr[l.id] || "").trim().slice(0, 255);
					if (name) await conn.query(`INSERT INTO ${T.optsLang} (id_option, id_lang, name) VALUES (?, ?, ?) AS v ON DUPLICATE KEY UPDATE name = v.name`, [idOpt, l.id, name]);
					else await conn.query(`DELETE FROM ${T.optsLang} WHERE id_option = ? AND id_lang = ?`, [idOpt, l.id]);
				}
			}
			if (preset.length) settings.default_options = type === "select" ? preset.slice(0, 1) : preset;
			await conn.query(`UPDATE ${T.defs} SET settings = ? WHERE id = ?`, [JSON.stringify(settings), idField]);
			// Прибрані варіанти: використані — вимкнути (значення лишаються), невикористані — видалити
			for (const c of cur) {
				if (keep.has(c.id)) continue;
				const [[u]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.vals} WHERE id_field = ? AND (id_option = ? OR JSON_CONTAINS(value_json, CAST(? AS JSON)))`, [idField, c.id, String(c.id)]);
				if (Number(u.n)) await conn.query(`UPDATE ${T.opts} SET active = 0 WHERE id = ?`, [c.id]);
				else await conn.query(`DELETE FROM ${T.opts} WHERE id = ?`, [c.id]);
			}
		}
		await conn.commit();
		if (recompute) recalc(entity).catch((e) => logging.error(e));
		return { id: idField, fields: await defsFull(entity) };
	} catch (e) {
		await conn.rollback().catch(() => {});
		if (e.code === "ER_DUP_ENTRY") throw httpErr(409, "fields.e.code_taken", { code });
		throw e;
	} finally {
		conn.release();
	}
}

/** Допустимі значення settings.scope: види клієнтів, воронки угод */
async function scopesOf(entity) {
	if (entity === "client") return ["person", "organization", "group"];
	if (entity !== "deal") return [];
	const [rows] = await pool.query(`SELECT id FROM \`${P}deals_pipeline\``);
	return rows.map((r) => String(r.id));
}
/** Значення, за яким поле стосується запису (null — сутність без поділу) */
async function scopeOf(q, entity, idEntity) {
	if (!SCOPES[entity]) return null;
	const [[r]] = await q.query(`SELECT ${SCOPES[entity]} AS s FROM \`${P}${ENTITIES[entity]}\` WHERE id = ?`, [idEntity]);
	return r ? String(r.s) : "";
}
const inScope = (f, scope) => scope === null || !f.settings.scope || f.settings.scope === scope;

/** Поле, формула або умови якого використовують код */
function usedBy(code, list) {
	const inRules = (c) => !!c && c.rules.some((x) => x.code === code);
	return list.find((f) => inRules(f.settings.visible) || inRules(f.settings.editable) || (f.type === "formula" && require("../../helpers/formula").compile(f.settings.formula).variables.includes(code))) || null;
}

/** Перерахувати формули всіх записів сутності (після зміни формули); записи без значень не чіпаються */
async function recalc(entity) {
	const list = await defs(entity, 0);
	if (!list.some((f) => f.type === "formula")) return 0;
	let last = 0;
	let n = 0;
	for (;;) {
		const [rows] = await pool.query(`SELECT DISTINCT id_entity AS id FROM ${T.vals} WHERE entity = ? AND id_entity > ? ORDER BY id_entity LIMIT 200`, [entity, last]);
		if (!rows.length) return n;
		for (const { id } of rows) {
			const values = await rawValues(pool, entity, id, list);
			const old = { ...values };
			await types.compute(list, values);
			for (const f of list) if (f.type === "formula" && values[f.code] !== old[f.code]) await store(pool, entity, id, f, values[f.code]);
			n++;
		}
		last = rows[rows.length - 1].id;
	}
}

/** Видалити поле разом зі значеннями й файлами */
async function deleteDef(entity, id) {
	entityOf(entity);
	await ensureSchema();
	const list = await defsFull(entity);
	const f = list.find((x) => x.id === Number(id));
	if (!f) throw httpErr(404, "fields.e.not_found");
	const by = usedBy(f.code, list.filter((x) => x.id !== f.id));
	if (by) throw httpErr(409, "fields.e.code_used", { code: f.code, by: by.code });
	await pool.query(`DELETE FROM ${T.defs} WHERE id = ? AND entity = ?`, [id, entity]);
	await files.cleanup({ all: true, entity, idField: f.id });
	return { fields: await defsFull(entity) };
}

async function reorder(entity, ids) {
	entityOf(entity);
	await ensureSchema();
	const list = (Array.isArray(ids) ? ids : []).map((x) => parseInt(x, 10)).filter(Boolean);
	for (let i = 0; i < list.length; i++) await pool.query(`UPDATE ${T.defs} SET sort = ? WHERE id = ? AND entity = ?`, [(i + 1) * 10, list[i], entity]);
	return { fields: await defsFull(entity) };
}

/** Кількість заповнених значень по полях (для налаштувань) */
async function usage(entity) {
	await ensureSchema();
	const [rows] = await pool.query(`SELECT id_field, COUNT(*) AS n FROM ${T.vals} WHERE entity = ? GROUP BY id_field`, [entity]);
	return Object.fromEntries(rows.map((r) => [r.id_field, Number(r.n)]));
}

/* ─── Значення ─── */

/** Значення запису за кодами полів list */
async function rawValues(q, entity, idEntity, list) {
	const [rows] = await q.query(`SELECT * FROM ${T.vals} WHERE entity = ? AND id_entity = ?`, [entity, idEntity]);
	const by = new Map(rows.map((v) => [Number(v.id_field), v]));
	return Object.fromEntries(list.map((f) => [f.code, valueOf(f, by.get(f.id) || {})]));
}

async function store(q, entity, idEntity, f, value) {
	if (isEmpty(value)) return q.query(`DELETE FROM ${T.vals} WHERE entity = ? AND id_entity = ? AND id_field = ?`, [entity, idEntity, f.id]);
	const row = types.toRow(f, value);
	return q.query(
		`INSERT INTO ${T.vals} (entity, id_entity, id_field, value_text, value_number, value_date, id_option, value_json, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW()) AS v
		 ON DUPLICATE KEY UPDATE value_text = v.value_text, value_number = v.value_number, value_date = v.value_date, id_option = v.id_option, value_json = v.value_json, date_edit = NOW()`,
		[entity, idEntity, f.id, row.value_text, row.value_number, row.value_date, row.id_option, row.value_json]
	);
}

/** Чи однакові значення; порядок ключів не важливий: MySQL переставляє ключі в JSON */
function same(a, b) {
	if (isEmpty(a) && isEmpty(b)) return true;
	const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== null).map((k) => [k, canon(v[k])])) : v);
	return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

const linkPairs = (list, values) => list.filter((f) => f.type === "link" && values[f.code]).map((f) => ({ target: f.settings.target, id: values[f.code] }));

/**
 * Поля запису зі значеннями. yesNo — ["Так", "Ні"] мовою користувача; opts.req — користувач: без полів, закритих для його груп.
 * visible — чи виконується умова показу, can_edit — чи можна змінити; поля поза строком дії — лише коли вони заповнені, без зміни.
 */
async function forEntity(entity, idEntity, idLang, yesNo, { req = null } = {}) {
	const all = await defs(entity, idLang);
	if (!all.length) return { fields: [] };
	const allowed = req ? new Map((await defs(entity, idLang, { req })).map((f) => [f.id, f])) : null;
	const values = await rawValues(pool, entity, idEntity, all);
	const names = await links.names(linkPairs(all, values), idLang);
	const day = today();
	const scope = await scopeOf(pool, entity, idEntity);
	return {
		fields: all
			.filter((f) => inScope(f, scope) && (!allowed || allowed.has(f.id)) && (types.inPeriod(f, day) || !isEmpty(values[f.code])))
			.map((f) => ({
				...(allowed ? allowed.get(f.id) : f),
				value: values[f.code],
				text: textOf(f, values[f.code], yesNo || ["1", "0"], names),
				visible: types.visible(f, values),
				can_edit: (allowed ? allowed.get(f.id).can_edit : f.can_edit) && types.inPeriod(f, day),
				...(f.type === "link" && values[f.code] ? { url: links.urlOf(req, f.settings.target, values[f.code]) } : {}),
			})),
	};
}

/** Число для звіту: щоб колонку можна було підсумувати; гроші — лише у валюті поля */
function numberOf(f, v) {
	if (["number", "percent"].includes(f.type) || (f.type === "formula" && f.settings.result !== "text")) return typeof v === "number" ? v : null;
	return f.type === "money" && v && v.currency === f.settings.currency ? Number(v.amount) : null;
}

/** Колонки полів з позначкою "у звіт" для реєстрів (controllers/reports): { columns, of(id) → { cf_<id поля>: значення } } */
async function reportColumns(entity, ids, ctx) {
	const only = (f) => !!f.settings.report;
	const fields = (await defs(entity, ctx.idLang, { req: ctx.req })).filter(only);
	const values = {};
	for (let i = 0; fields.length && i < ids.length; i += 1000) Object.assign(values, (await listValues(entity, ids.slice(i, i + 1000), ctx.idLang, [ctx.t("fields.yes"), ctx.t("fields.no")], { req: ctx.req, only, numbers: true })).values);
	return {
		columns: fields.map((f) => [`cf_${f.id}`, 18, undefined, f.type === "money" ? `${f.name}, ${f.settings.currency}` : f.name]),
		of: (id) => Object.fromEntries(Object.entries(values[id] || {}).map(([k, v]) => [`cf_${k}`, v])),
	};
}

/** Значення для списку: { idEntity: { idField: text } } — поля show_in_list (або only(f)); opts.req — без закритих для його груп; numbers — числа числами */
async function listValues(entity, ids, idLang, yesNo, { req = null, only = (f) => f.show_in_list, numbers = false } = {}) {
	const fields = (await defs(entity, idLang, { req })).filter(only);
	const list = (ids || []).map(Number).filter(Boolean);
	if (!fields.length || !list.length) return { fields, values: {} };
	const by = new Map(fields.map((f) => [f.id, f]));
	const [rows] = await pool.query(`SELECT * FROM ${T.vals} WHERE entity = ? AND id_entity IN (?) AND id_field IN (?)`, [entity, list, fields.map((f) => f.id)]);
	const read = rows.map((v) => ({ id: v.id_entity, f: by.get(Number(v.id_field)), value: valueOf(by.get(Number(v.id_field)), v) }));
	const names = await links.names(read.filter((x) => x.f.type === "link").map((x) => ({ target: x.f.settings.target, id: x.value })), idLang);
	const values = {};
	for (const x of read) (values[x.id] = values[x.id] || {})[x.f.id] = (numbers ? numberOf(x.f, x.value) : null) ?? textOf(x.f, x.value, yesNo || ["1", "0"], names);
	return { fields, values };
}

/**
 * Зберегти значення: values = { idField: value }; поля, яких немає у values, не змінюються.
 * Поле, приховане умовою, закрите для зміни умовою, ролями або строком дії, лишається як було.
 * Повертає зміни [{ id, code, name, old, new }] — для історії запису (пише викликач).
 */
async function saveForEntity(entity, idEntity, values, idLang, yesNo, { req = null } = {}) {
	entityOf(entity);
	const [[exists]] = await pool.query(`SELECT id FROM \`${P}${ENTITIES[entity]}\` WHERE id = ?`, [idEntity]);
	if (!exists) throw httpErr(404, "fields.e.record");
	const all = await defs(entity, idLang);
	const allowed = new Map((req ? await defs(entity, idLang, { req }) : all).map((f) => [f.id, f.can_edit]));
	const input = values && typeof values === "object" ? values : {};
	const day = today();
	const scope = await scopeOf(pool, entity, idEntity);
	const given = all.filter((f) => inScope(f, scope) && String(f.id) in input && allowed.get(f.id) && types.inPeriod(f, day));
	const changes = [];
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		// Блокування запису: одночасні збереження не рахують формули зі старих значень
		await conn.query(`SELECT id FROM \`${P}${ENTITIES[entity]}\` WHERE id = ? FOR UPDATE`, [idEntity]);
		const old = await rawValues(conn, entity, idEntity, all);
		const next = { ...old };
		const parsed = new Map();
		for (const f of given) {
			let v;
			try {
				v = types.parse(f, input[f.id]);
			} catch (e) {
				// Помилка в полі, яке умова однаково приховує, не заважає зберегти решту
				parsed.set(f.id, { error: e });
				continue;
			}
			if (f.type === "table") v = await types.computeRows(f, v);
			parsed.set(f.id, { value: v });
			next[f.code] = v;
		}
		await types.compute(all, next);
		// Умови одного поля можуть залежати від іншого, яке саме стало прихованим, — повторюємо, доки набір не усталиться
		let open = given;
		for (let i = 0; i <= given.length; i++) {
			const keep = open.filter((f) => types.visible(f, next) && types.editable(f, next));
			if (keep.length === open.length) break;
			for (const f of open) if (!keep.includes(f)) next[f.code] = old[f.code];
			open = keep;
			await types.compute(all, next);
		}
		for (const f of open) {
			const p = parsed.get(f.id);
			if (p.error) throw p.error;
			const v = p.value;
			if (isEmpty(v)) {
				if (f.required) throw httpErr(400, "fields.e.required", { name: f.name });
				continue;
			}
			if (f.type === "link" && v !== old[f.code] && !(await links.find(req, f.settings.target, { id: v }, idLang)).length) throw httpErr(400, "fields.e.link", { name: f.name });
			if (f.type === "file" || f.type === "image") next[f.code] = await files.resolve(conn, { entity, idEntity, field: f }, v);
		}
		const names = await links.names([...linkPairs(all, old), ...linkPairs(all, next)], idLang);
		for (const f of all) {
			if (f.type !== "formula" && !open.includes(f)) continue;
			const a = textOf(f, old[f.code], yesNo || ["1", "0"], names);
			const b = textOf(f, next[f.code], yesNo || ["1", "0"], names);
			if (same(old[f.code], next[f.code])) continue;
			await store(conn, entity, idEntity, f, next[f.code]);
			if (f.type === "file" || f.type === "image") await files.mark(conn, { entity, idEntity, idField: f.id }, (next[f.code] || []).map((x) => x.code));
			changes.push({ id: f.id, code: f.code, name: f.name, old: f.restricted && a !== null ? HIDDEN : a, new: f.restricted && b !== null ? HIDDEN : b });
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return changes;
}

/** Значення за кодом поля { code: сире значення } — для автоматизацій, вебхуків і шаблонів документів */
async function codesOf(entity, idEntity, { req = null } = {}) {
	await ensureSchema();
	const list = await defs(entity, 0, { req });
	const values = list.length ? await rawValues(pool, entity, idEntity, list) : {};
	return Object.fromEntries(Object.entries(values).filter(([, v]) => !isEmpty(v)));
}

/**
 * Зберегти за кодами (API): map { код: значення }; варіант списку — id або назва (без урахування регістру).
 * Невідомі коди — помилка fields.e.unknown_code. Повертає зміни, як saveForEntity.
 */
async function saveByCodes(entity, idEntity, map, idLang, { req = null } = {}) {
	if (!map || typeof map !== "object" || Array.isArray(map)) return [];
	const list = await defs(entity, idLang || 1, { req });
	const values = {};
	for (const [code, raw] of Object.entries(map)) {
		const f = list.find((x) => x.code === code);
		if (!f) throw httpErr(400, "fields.e.unknown_code", { code: String(code).slice(0, 64) });
		const opt = (v) => {
			if (v === null || v === "") return v;
			const n = parseInt(v, 10);
			if (String(n) === String(v).trim() && f.options.some((o) => o.id === n)) return n;
			const o = f.options.find((x) => String(x.name).toLowerCase() === String(v).trim().toLowerCase());
			return o ? o.id : v;
		};
		values[f.id] = f.type === "select" ? opt(raw) : f.type === "multiselect" ? (Array.isArray(raw) ? raw : [raw]).map(opt) : raw;
	}
	return saveForEntity(entity, idEntity, values, idLang || 1, ["1", "0"], { req });
}

/** Текст значень за кодом поля { code: "текст" } мовою idLang — для шаблонів документів ({{ fields.код }}) */
async function textsOf(entity, idEntity, idLang, yesNo) {
	const { fields } = await forEntity(entity, idEntity, idLang, yesNo);
	return Object.fromEntries(fields.filter((f) => f.text != null).map((f) => [f.code, f.text]));
}

// Поле, закрите для частини груп, у фільтрі й пошуку не працює: інакше значення можна було б підібрати
const OPEN = `EXISTS (SELECT 1 FROM ${T.defs} cfd WHERE cfd.id = cfv.id_field AND cfd.restricted = 0)`;

/** Пошук у полях з позначкою "шукати": SQL-умова для alias.id і її параметри. Перед використанням — ensureSchema() */
function searchSql(entity, q, alias) {
	const s = String(q || "").trim().slice(0, 100);
	if (!ENTITIES[entity] || !s) return null;
	return {
		sql: `${alias}.id IN (SELECT cfv.id_entity FROM ${T.vals} cfv JOIN ${T.defs} cfd ON cfd.id = cfv.id_field AND cfd.searchable = 1 AND cfd.restricted = 0 AND cfd.active = 1 WHERE cfv.entity = ? AND cfv.value_text LIKE ?)`,
		params: [entity, "%" + s.replace(/[%_\\]/g, "\\$&") + "%"],
	};
}

/**
 * Фільтр списку за додатковими полями (синхронно, без запиту описів — усе через параметри).
 * cf — масив або JSON-рядок [{ id, op, v, v2 }]:
 *   like (текст містить v) · min / max (число) · from / to (дата YYYY-MM-DD) · is (так/ні: 1 | 0)
 *   id (посилання: v — id запису) · in (варіанти списку: v — масив id) · set (заповнено) · empty (не заповнено)
 * Повертає { where: [sql…], params } для alias.id запису сутності.
 */
function filterSql(entity, cf, alias) {
	const out = { where: [], params: [] };
	if (!ENTITIES[entity]) return out;
	let list = cf;
	if (typeof list === "string") list = parseJson(list);
	if (!Array.isArray(list)) return out;
	// Валідатор запитів загортає рядок у масив: ["[{…}]"]
	list = list.flatMap((x) => (typeof x === "string" ? parseJson(x) || [] : x));
	for (const c of list.slice(0, 20)) {
		const idField = parseInt(c && c.id, 10);
		if (!(idField > 0)) continue;
		const base = `SELECT 1 FROM ${T.vals} cfv WHERE cfv.entity = ? AND cfv.id_entity = ${alias}.id AND cfv.id_field = ? AND ${OPEN}`;
		const p = [entity, idField];
		let cond = null;
		const v = c.v;
		switch (c.op) {
			case "like": {
				const s = String(v == null ? "" : v).trim().slice(0, 200);
				if (!s) continue;
				// Файли й таблиці — за назвою файлу або вмістом рядків
				cond = "(cfv.value_text LIKE ? OR CAST(cfv.value_json AS CHAR) LIKE ?)";
				p.push("%" + s.replace(/[%_\\]/g, "\\$&") + "%");
				p.push("%" + s.replace(/[%_\\]/g, "\\$&") + "%");
				break;
			}
			case "min":
			case "max": {
				const n = Number(String(v).replace(",", "."));
				if (v === "" || v == null || !isFinite(n)) continue;
				cond = `cfv.value_number ${c.op === "min" ? ">=" : "<="} ?`;
				p.push(n);
				break;
			}
			case "from":
			case "to":
				if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v || ""))) continue;
				cond = `cfv.value_date ${c.op === "from" ? ">=" : "<="} ?`;
				p.push(String(v));
				break;
			case "id": {
				const n = parseInt(v, 10);
				if (!(n > 0)) continue;
				cond = "cfv.value_number = ?";
				p.push(n);
				break;
			}
			case "is":
				if (v !== 0 && v !== 1 && v !== "0" && v !== "1" && v !== true && v !== false) continue;
				cond = "cfv.value_number = ?";
				p.push(v === true || v === 1 || v === "1" ? 1 : 0);
				break;
			case "in": {
				const ids = (Array.isArray(v) ? v : [v]).map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 100);
				if (!ids.length) continue;
				cond = "(cfv.id_option IN (?) OR JSON_OVERLAPS(cfv.value_json, CAST(? AS JSON)))";
				p.push(ids, JSON.stringify(ids));
				break;
			}
			case "set":
				out.where.push(`EXISTS (${base})`);
				out.params.push(...p);
				continue;
			case "empty":
				out.where.push(`NOT EXISTS (${base})`);
				out.params.push(...p);
				continue;
			default:
				continue;
		}
		out.where.push(`EXISTS (${base} AND ${cond})`);
		out.params.push(...p);
	}
	return out;
}

/** Видалити значення запису (при видаленні запису назавжди) */
async function purge(entity, idEntity) {
	await ensureSchema();
	await pool.query(`DELETE FROM ${T.vals} WHERE entity = ? AND id_entity = ?`, [entity, idEntity]);
	await files.cleanup({ all: true, entity, idEntity });
}

module.exports = { ENTITIES, SCOPES, TYPES, T, ensureSchema, languages, defsFull, defs, recalc, saveDef, deleteDef, reorder, usage, forEntity, listValues, reportColumns, saveForEntity, codesOf, textsOf, searchSql, filterSql, saveByCodes, purge };
