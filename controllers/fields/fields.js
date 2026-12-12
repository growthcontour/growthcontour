"use strict";
const { isEmail } = require("../../helpers/security");

/**
 * Додаткові поля для замовлень, лідів і товарів (у клієнтів і угод — власні, controllers/clients/fields.js і deals).
 *
 * Таблиці (створюються самі, ensureSchema):
 *   custom_fields               — опис поля: сутність, код, тип, обов'язковість, показ у списку, порядок
 *   custom_fields_lang          — назва й підказка кожною мовою
 *   custom_fields_options       — варіанти для select / multiselect (+ _lang)
 *   custom_fields_values        — значення: сутність + id запису + поле
 * Право: settings.fields (налаштування). Значення змінюються з правом редагування самого запису.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const logging = require("../../logging/logging");

const T = {
	defs: `\`${P}custom_fields\``,
	defsLang: `\`${P}custom_fields_lang\``,
	opts: `\`${P}custom_fields_options\``,
	optsLang: `\`${P}custom_fields_options_lang\``,
	vals: `\`${P}custom_fields_values\``,
};
// Сутність → таблиця записів (перевірка існування)
const ENTITIES = { order: "orders", lead: "leads", product: "products" };
const TYPES = ["text", "textarea", "number", "date", "boolean", "select", "multiselect", "url", "email", "phone"];
const PAGE_NAMES = { uk: "Додаткові поля", en: "Custom fields", de: "Zusatzfelder", es: "Campos personalizados", fr: "Champs personnalisés", it: "Campi personalizzati", pl: "Pola dodatkowe", pt: "Campos personalizados", nl: "Extra velden", ja: "カスタムフィールド", ko: "사용자 정의 필드", zh: "自定义字段" };

const httpErr = (status, message, params) => Object.assign(new Error(message), { status, params });
const parseJson = (x) => {
	if (x == null || typeof x !== "string") return x;
	try {
		return JSON.parse(x);
	} catch {
		return null;
	}
};
const ymd = (d) => {
	if (!d) return null;
	if (typeof d === "string") return d.slice(0, 10);
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
function entityOf(entity) {
	if (!ENTITIES[entity]) throw httpErr(400, "fields.e.entity");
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
	  \`entity\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'order, lead, product',
	  \`code\` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'ключ для API, автоматизацій і шаблонів',
	  \`field_type\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'text',
	  \`is_required\` tinyint(1) NOT NULL DEFAULT '0',
	  \`show_in_list\` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'колонка в списку',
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
	  \`value_json\` json DEFAULT NULL COMMENT 'multiselect: масив id варіантів',
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`entity\`,\`id_entity\`,\`id_field\`),
	  KEY \`idx_field_option\` (\`id_field\`,\`id_option\`),
	  KEY \`idx_field_number\` (\`id_field\`,\`value_number\`),
	  KEY \`idx_field_date\` (\`id_field\`,\`value_date\`),
	  CONSTRAINT \`fk_custom_fields_values\` FOREIGN KEY (\`id_field\`) REFERENCES ${T.defs} (\`id\`) ON DELETE CASCADE
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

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
		active: Number(d.active) === 1,
		sort: Number(d.sort),
		i18n: Object.fromEntries(dl.filter((x) => x.id_field === d.id).map((x) => [x.id_lang, { name: x.name, placeholder: x.placeholder || "" }])),
		options: opts
			.filter((o) => o.id_field === d.id)
			.map((o) => ({ id: Number(o.id), color: o.color, active: Number(o.active) === 1, i18n: Object.fromEntries(ol.filter((x) => x.id_option === o.id).map((x) => [x.id_lang, x.name])) })),
	}));
}

const pick = (map, idLang, defLang) => (map && (map[idLang] || map[defLang] || Object.values(map).find(Boolean))) || "";

/** Поля сутності мовою користувача (для карток і списків) */
async function defs(entity, idLang, { activeOnly = true } = {}) {
	const full = await defsFull(entity, { activeOnly });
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
			name: tr.name || d.code,
			placeholder: tr.placeholder || "",
			options: d.options.map((o) => ({ id: o.id, color: o.color, active: o.active, name: pick(o.i18n, idLang, dl) })),
		};
	});
}

const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** Створити / змінити поле. body { id?, code, type, required, show_in_list, active, i18n: { idLang: { name, placeholder } }, options: [{ id?, color, active, i18n: { idLang: name } }] } */
async function saveDef(entity, body) {
	entityOf(entity);
	await ensureSchema();
	const b = body || {};
	const id = parseInt(b.id, 10) || 0;
	const code = String(b.code || "").trim().toLowerCase();
	if (!CODE_RE.test(code)) throw httpErr(400, "fields.e.code");
	const type = TYPES.includes(b.type) ? b.type : null;
	if (!type) throw httpErr(400, "fields.e.type");
	const langs = await languages();
	const i18n = b.i18n && typeof b.i18n === "object" ? b.i18n : {};
	const names = langs.map((l) => ({ id: l.id, name: String((i18n[l.id] && i18n[l.id].name) || "").trim().slice(0, 255), placeholder: String((i18n[l.id] && i18n[l.id].placeholder) || "").trim().slice(0, 255) }));
	if (!names.some((n) => n.name)) throw httpErr(400, "fields.e.name");
	const withOptions = type === "select" || type === "multiselect";
	const options = withOptions ? (Array.isArray(b.options) ? b.options : []).slice(0, 200) : [];
	if (withOptions && !options.some((o) => o && o.i18n && Object.values(o.i18n).some((v) => String(v || "").trim()))) throw httpErr(400, "fields.e.options");

	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[dup]] = await conn.query(`SELECT id FROM ${T.defs} WHERE entity = ? AND code = ? AND id <> ?`, [entity, code, id]);
		if (dup) throw httpErr(409, "fields.e.code_taken", { code });
		let idField = id;
		const flags = [b.required ? 1 : 0, b.show_in_list ? 1 : 0, b.active === false || b.active === 0 || b.active === "0" ? 0 : 1];
		if (id) {
			const [[cur]] = await conn.query(`SELECT id, field_type FROM ${T.defs} WHERE id = ? AND entity = ? FOR UPDATE`, [id, entity]);
			if (!cur) throw httpErr(404, "fields.e.not_found");
			// Тип змінювати можна лише між сумісними (значення зберігаються в різних колонках)
			const group = (t) => (["text", "textarea", "url", "email", "phone"].includes(t) ? "text" : t === "select" || t === "multiselect" ? t : t);
			if (group(cur.field_type) !== group(type)) {
				const [[used]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.vals} WHERE id_field = ?`, [id]);
				if (Number(used.n)) throw httpErr(409, "fields.e.type_change");
			}
			await conn.query(`UPDATE ${T.defs} SET code = ?, field_type = ?, is_required = ?, show_in_list = ?, active = ?, date_edit = NOW() WHERE id = ?`, [code, type, ...flags, id]);
		} else {
			const [[mx]] = await conn.query(`SELECT COALESCE(MAX(sort), 0) AS s FROM ${T.defs} WHERE entity = ?`, [entity]);
			const [ins] = await conn.query(
				`INSERT INTO ${T.defs} (entity, code, field_type, is_required, show_in_list, active, sort, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
				[entity, code, type, ...flags, Number(mx.s) + 10]
			);
			idField = ins.insertId;
		}
		for (const n of names) {
			if (n.name) await conn.query(`INSERT INTO ${T.defsLang} (id_field, id_lang, name, placeholder) VALUES (?, ?, ?, ?) AS v ON DUPLICATE KEY UPDATE name = v.name, placeholder = v.placeholder`, [idField, n.id, n.name, n.placeholder || null]);
			else await conn.query(`DELETE FROM ${T.defsLang} WHERE id_field = ? AND id_lang = ?`, [idField, n.id]);
		}
		if (withOptions) {
			const [cur] = await conn.query(`SELECT id FROM ${T.opts} WHERE id_field = ?`, [idField]);
			const keep = new Set();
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
				for (const l of langs) {
					const name = String(tr[l.id] || "").trim().slice(0, 255);
					if (name) await conn.query(`INSERT INTO ${T.optsLang} (id_option, id_lang, name) VALUES (?, ?, ?) AS v ON DUPLICATE KEY UPDATE name = v.name`, [idOpt, l.id, name]);
					else await conn.query(`DELETE FROM ${T.optsLang} WHERE id_option = ? AND id_lang = ?`, [idOpt, l.id]);
				}
			}
			// Прибрані варіанти: використані — вимкнути (значення лишаються), невикористані — видалити
			for (const c of cur) {
				if (keep.has(c.id)) continue;
				const [[u]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.vals} WHERE id_field = ? AND (id_option = ? OR JSON_CONTAINS(value_json, CAST(? AS JSON)))`, [idField, c.id, String(c.id)]);
				if (Number(u.n)) await conn.query(`UPDATE ${T.opts} SET active = 0 WHERE id = ?`, [c.id]);
				else await conn.query(`DELETE FROM ${T.opts} WHERE id = ?`, [c.id]);
			}
		}
		await conn.commit();
		return { id: idField, fields: await defsFull(entity) };
	} catch (e) {
		await conn.rollback().catch(() => {});
		if (e.code === "ER_DUP_ENTRY") throw httpErr(409, "fields.e.code_taken", { code });
		throw e;
	} finally {
		conn.release();
	}
}

/** Видалити поле разом зі значеннями */
async function deleteDef(entity, id) {
	entityOf(entity);
	await ensureSchema();
	await pool.query(`DELETE FROM ${T.defs} WHERE id = ? AND entity = ?`, [id, entity]);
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

function valueOf(type, v) {
	switch (type) {
		case "number":
			return v.value_number != null ? Number(v.value_number) : null;
		case "date":
			return v.value_date ? ymd(v.value_date) : null;
		case "boolean":
			return v.value_number != null ? Number(v.value_number) === 1 : null;
		case "select":
			return v.id_option ? Number(v.id_option) : null;
		case "multiselect":
			return parseJson(v.value_json) || [];
		default:
			return v.value_text || null;
	}
}

/** Текст значення; yes / no — підписи мовою користувача */
function textOf(f, val, yesNo) {
	if (val === null || val === undefined || val === "" || (Array.isArray(val) && !val.length)) return null;
	if (f.type === "boolean") return val ? yesNo[0] : yesNo[1];
	if (f.type === "select") return (f.options.find((o) => o.id === val) || {}).name || null;
	if (f.type === "multiselect") return f.options.filter((o) => val.includes(o.id)).map((o) => o.name).join(", ") || null;
	return String(val);
}

/** Поля запису зі значеннями. yesNo — ["Так", "Ні"] мовою користувача */
async function forEntity(entity, idEntity, idLang, yesNo) {
	const fields = await defs(entity, idLang);
	if (!fields.length) return { fields: [] };
	const [vals] = await pool.query(`SELECT * FROM ${T.vals} WHERE entity = ? AND id_entity = ?`, [entity, idEntity]);
	const by = new Map(vals.map((v) => [v.id_field, v]));
	return {
		fields: fields.map((f) => {
			const value = valueOf(f.type, by.get(f.id) || {});
			return { ...f, value, text: textOf(f, value, yesNo || ["1", "0"]) };
		}),
	};
}

/** Значення для списку: { idEntity: { idField: text } } — лише поля show_in_list */
async function listValues(entity, ids, idLang, yesNo) {
	const fields = (await defs(entity, idLang)).filter((f) => f.show_in_list);
	const list = (ids || []).map(Number).filter(Boolean);
	if (!fields.length || !list.length) return { fields, values: {} };
	const [vals] = await pool.query(`SELECT * FROM ${T.vals} WHERE entity = ? AND id_entity IN (?) AND id_field IN (?)`, [entity, list, fields.map((f) => f.id)]);
	const values = {};
	for (const v of vals) {
		const f = fields.find((x) => x.id === v.id_field);
		(values[v.id_entity] = values[v.id_entity] || {})[f.id] = textOf(f, valueOf(f.type, v), yesNo || ["1", "0"]);
	}
	return { fields, values };
}

/**
 * Зберегти значення: values = { idField: value }; поля, яких немає у values, не змінюються.
 * Повертає зміни [{ id, code, name, old, new }] — для історії запису (пише викликач).
 */
async function saveForEntity(entity, idEntity, values, idLang, yesNo) {
	entityOf(entity);
	const [[exists]] = await pool.query(`SELECT id FROM \`${P}${ENTITIES[entity]}\` WHERE id = ?`, [idEntity]);
	if (!exists) throw httpErr(404, "fields.e.record");
	const { fields } = await forEntity(entity, idEntity, idLang, yesNo);
	const input = values && typeof values === "object" ? values : {};
	const changes = [];
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		for (const f of fields) {
			if (!(String(f.id) in input)) continue;
			const raw = input[f.id];
			const row = { value_text: null, value_number: null, value_date: null, id_option: null, value_json: null };
			let empty = raw === null || raw === undefined || raw === "" || (Array.isArray(raw) && !raw.length);
			if (!empty) {
				const s = String(raw).trim();
				switch (f.type) {
					case "number": {
						const n = Number(s.replace(",", "."));
						if (!isFinite(n)) throw httpErr(400, "fields.e.number", { name: f.name });
						row.value_number = n;
						break;
					}
					case "date":
						if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw httpErr(400, "fields.e.date", { name: f.name });
						row.value_date = s;
						break;
					case "boolean":
						row.value_number = raw === true || raw === 1 || s === "1" || s === "true" ? 1 : 0;
						break;
					case "select": {
						const id = parseInt(raw, 10);
						if (!f.options.some((o) => o.id === id)) throw httpErr(400, "fields.e.option", { name: f.name });
						row.id_option = id;
						break;
					}
					case "multiselect": {
						const ids = [...new Set((Array.isArray(raw) ? raw : [raw]).map((x) => parseInt(x, 10)))].filter((id) => f.options.some((o) => o.id === id));
						if (!ids.length) empty = true;
						else row.value_json = JSON.stringify(ids);
						break;
					}
					case "email":
						if (!isEmail(s)) throw httpErr(400, "fields.e.email", { name: f.name });
						row.value_text = s.toLowerCase().slice(0, 255);
						break;
					case "url":
						if (!/^https?:\/\/\S+$/i.test(s)) throw httpErr(400, "fields.e.url", { name: f.name });
						row.value_text = s.slice(0, 2000);
						break;
					case "textarea":
						row.value_text = s.slice(0, 10000);
						break;
					default:
						row.value_text = s.slice(0, 1000);
				}
			}
			if (empty && f.required) throw httpErr(400, "fields.e.required", { name: f.name });
			const next = empty ? null : textOf(f, valueOf(f.type, row), yesNo || ["1", "0"]);
			if (next === f.text) continue;
			if (empty) await conn.query(`DELETE FROM ${T.vals} WHERE entity = ? AND id_entity = ? AND id_field = ?`, [entity, idEntity, f.id]);
			else
				await conn.query(
					`INSERT INTO ${T.vals} (entity, id_entity, id_field, value_text, value_number, value_date, id_option, value_json, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW()) AS v
					 ON DUPLICATE KEY UPDATE value_text = v.value_text, value_number = v.value_number, value_date = v.value_date, id_option = v.id_option, value_json = v.value_json, date_edit = NOW()`,
					[entity, idEntity, f.id, row.value_text, row.value_number, row.value_date, row.id_option, row.value_json]
				);
			changes.push({ id: f.id, code: f.code, name: f.name, old: f.text, new: next });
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
async function codesOf(entity, idEntity) {
	await ensureSchema();
	const [rows] = await pool.query(
		`SELECT d.code, d.field_type, v.* FROM ${T.vals} v JOIN ${T.defs} d ON d.id = v.id_field WHERE v.entity = ? AND v.id_entity = ? AND d.active = 1`,
		[entity, idEntity]
	);
	return Object.fromEntries(rows.map((r) => [r.code, valueOf(r.field_type, r)]));
}

/**
 * Зберегти за кодами (API): map { код: значення }; варіант списку — id або назва (без урахування регістру).
 * Невідомі коди — помилка fields.e.unknown_code. Повертає зміни, як saveForEntity.
 */
async function saveByCodes(entity, idEntity, map, idLang) {
	if (!map || typeof map !== "object" || Array.isArray(map)) return [];
	const list = await defs(entity, idLang || 1);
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
	return saveForEntity(entity, idEntity, values, idLang || 1, ["1", "0"]);
}

/** Текст значень за кодом поля { code: "текст" } мовою idLang — для шаблонів документів ({{ fields.код }}) */
async function textsOf(entity, idEntity, idLang, yesNo) {
	const { fields } = await forEntity(entity, idEntity, idLang, yesNo);
	return Object.fromEntries(fields.filter((f) => f.text != null).map((f) => [f.code, f.text]));
}

/**
 * Фільтр списку за додатковими полями (синхронно, без запиту описів — усе через параметри).
 * cf — масив або JSON-рядок [{ id, op, v, v2 }]:
 *   like (текст містить v) · min / max (число) · from / to (дата YYYY-MM-DD) · is (так/ні: 1 | 0)
 *   in (варіанти списку: v — масив id) · set (заповнено) · empty (не заповнено)
 * Повертає { where: [sql…], params } для alias.id запису сутності.
 */
function filterSql(entity, cf, alias) {
	const out = { where: [], params: [] };
	if (!ENTITIES[entity]) return out;
	let list = cf;
	if (typeof list === "string") list = parseJson(list);
	if (!Array.isArray(list)) return out;
	for (const c of list.slice(0, 20)) {
		const idField = parseInt(c && c.id, 10);
		if (!(idField > 0)) continue;
		const base = `SELECT 1 FROM ${T.vals} cfv WHERE cfv.entity = ? AND cfv.id_entity = ${alias}.id AND cfv.id_field = ?`;
		const p = [entity, idField];
		let cond = null;
		const v = c.v;
		switch (c.op) {
			case "like": {
				const s = String(v == null ? "" : v).trim().slice(0, 200);
				if (!s) continue;
				cond = "cfv.value_text LIKE ?";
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
}

module.exports = { ENTITIES, TYPES, T, ensureSchema, languages, defsFull, defs, saveDef, deleteDef, reorder, usage, forEntity, listValues, saveForEntity, codesOf, textsOf, filterSql, saveByCodes, purge };
