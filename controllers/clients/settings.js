const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const dict = require("./dictionaries");

const P = config.get("configDatabase").prefix;

// Варіанти списків — коди; підписи в мовному файлі (dicts.o.*)
const KINDS = ["person", "organization", "group"];
const KINDS_ALL = ["all", ...KINDS];

/**
 * Опис довідників для універсального редактора.
 * fields — поля основної таблиці (крім code/sort/active/is_system), lang — поля перекладу,
 * usage — де використовується (захист від видалення).
 * Нове поле або новий довідник додається тут — редактор підхопить сам.
 */
const SETTINGS = {
	lifecycle_stages: {
		fields: [{ name: "is_customer", type: "bool" }],
		lang: [{ name: "name", required: true }],
		usage: { table: "clients", col: "id_lifecycle" },
	},
	tags: {
		fields: [],
		lang: [
			{ name: "name", required: true },
			{ name: "description" },
		],
		usage: { table: "clients_tag_links", col: "id_tag" },
	},
	legal_types: {
		fields: [
			{ name: "kind", type: "select", options: KINDS, required: true },
			{ name: "required_identifiers", type: "text", max: 255 },
		],
		lang: [
			{ name: "name", required: true },
			{ name: "short_name" },
		],
		usage: { table: "clients", col: "id_legal_type" },
	},
	identifier_types: {
		fields: [
			{ name: "applies_kind", type: "select", options: KINDS_ALL, required: true },
			{ name: "country", type: "country" },
			{ name: "validation_regex", type: "regex", max: 255 },
			{ name: "is_unique", type: "bool" },
		],
		lang: [{ name: "name", required: true }],
		usage: { table: "clients_identifiers", col: "id_identifier_type" },
	},
	contact_types: {
		fields: [
			{
				name: "normalize",
				type: "select",
				options: ["none", "phone", "email", "username", "url"],
				system: true,
			},
			{ name: "url_template", type: "text", max: 255 },
			{ name: "use_for_dedup", type: "bool", system: true },
		],
		lang: [{ name: "name", required: true }],
		usage: { table: "clients_contact_points", col: "id_contact_type" },
	},
	address_types: {
		fields: [],
		lang: [{ name: "name", required: true }],
		usage: { table: "clients_addresses", col: "id_address_type" },
	},
	relationship_types: {
		fields: [
			{ name: "from_kind", type: "select", options: KINDS_ALL, required: true },
			{ name: "to_kind", type: "select", options: KINDS_ALL, required: true },
			{ name: "is_symmetric", type: "bool" },
		],
		lang: [
			{ name: "name", required: true },
			{ name: "reverse_name" },
		],
		usage: { table: "clients_relationships", col: "id_relationship_type" },
	},
	role_types: {
		fields: [],
		lang: [{ name: "name", required: true }],
		usage: { table: "clients_roles", col: "id_role_type" },
	},
};

function httpErr(status, message, params) {
	const e = new Error(message);
	e.status = status;
	if (params) e.params = params;
	return e;
}

// Колонки таблиць: редагуємо лише ті поля, що реально існують (різні версії схеми)
const colsCache = new Map();
async function columns(table) {
	if (!colsCache.has(table)) {
		const [rows] = await pool.query(`SHOW COLUMNS FROM ${P}${table}`);
		colsCache.set(table, new Set(rows.map((r) => r.Field)));
	}
	return colsCache.get(table);
}

function meta(key) {
	const s = SETTINGS[key];
	const d = dict.DICTS[key];
	if (!s || !d) throw httpErr(404, "clients.errors.unknown_dictionary");
	return { s, d };
}

/** Опис для сторінки: поля, яких немає в БД, прибрано */
async function describe() {
	const out = [];
	for (const [key, s] of Object.entries(SETTINGS)) {
		const d = dict.DICTS[key];
		if (!d) continue;
		const cols = await columns(d.table);
		const lcols = await columns(d.table + "_lang");
		out.push({
			key,
			hasColors: cols.has("color_text") && cols.has("color_background"),
			hasIcon: cols.has("icon"),
			hasSystem: cols.has("is_system"),
			fields: s.fields.filter((f) => cols.has(f.name)),
			lang: s.lang.filter((f) => lcols.has(f.name)),
		});
	}
	return out;
}

/** Усі записи довідника з перекладами всіма мовами і кількістю використань */
async function listRows(key) {
	const { s, d } = meta(key);
	const [rows] = await pool.query(`SELECT * FROM ${P}${d.table} ORDER BY sort, id`);
	const [trs] = await pool.query(`SELECT * FROM ${P}${d.table}_lang`);
	const [used] = await pool.query(`SELECT \`${s.usage.col}\` AS id, COUNT(*) AS n FROM ${P}${s.usage.table} WHERE \`${s.usage.col}\` IS NOT NULL GROUP BY \`${s.usage.col}\``);
	const usedMap = new Map(used.map((u) => [Number(u.id), Number(u.n)]));

	const byId = new Map(rows.map((r) => [r.id, { ...r, i18n: {}, used: usedMap.get(r.id) || 0 }]));
	for (const t of trs) {
		const r = byId.get(t[d.fk]);
		if (!r) continue;
		const { id, id_lang, [d.fk]: _omit, ...fields } = t;
		r.i18n[id_lang] = fields;
	}
	return [...byId.values()];
}

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CODE_RE = /^[a-z][a-z0-9_]{0,31}$/;

/** Створити (id = null) або оновити запис */
async function saveRow(key, id, b) {
	const { s, d } = meta(key);
	const cols = await columns(d.table);
	const lcols = await columns(d.table + "_lang");
	const langs = (await dict.languages()).list;

	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();

		let cur = null;
		if (id) {
			[[cur]] = await conn.query(`SELECT * FROM ${P}${d.table} WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "clients.errors.record_not_found");
		}
		const isSystem = cur && Number(cur.is_system) === 1;

		const set = {};

		// Код: у системних записах незмінний — на нього спирається логіка. Порожній — генеруємо
		const code =
			String(b.code || "")
				.trim()
				.toLowerCase() || (cur ? cur.code : "c_" + Date.now().toString(36));
		if (!isSystem) {
			if (!CODE_RE.test(code)) throw httpErr(400, "clients.errors.bad_code");
			const [[dup]] = await conn.query(`SELECT id FROM ${P}${d.table} WHERE code = ? AND id <> ? LIMIT 1`, [code, id || 0]);
			if (dup) throw httpErr(409, "clients.errors.code_exists");
			set.code = code;
		}

		for (const f of s.fields) {
			if (!cols.has(f.name)) continue;
			if (isSystem && f.system) continue;
			let v = b[f.name];
			if (f.type === "bool") v = v === true || v === 1 || v === "1" ? 1 : 0;
			else if (f.type === "select") {
				v = String(v || "");
				if (!f.options.includes(v)) throw httpErr(400, "clients.errors.setting_bad_value", { field: f.name });
			} else if (f.type === "country") {
				v = String(v || "")
					.trim()
					.toUpperCase();
				if (v && !/^[A-Z]{2}$/.test(v)) throw httpErr(400, "clients.errors.bad_country");
				v = v || null;
			} else if (f.type === "regex") {
				v = String(v || "")
					.trim()
					.slice(0, f.max || 255);
				if (v) {
					try {
						new RegExp(v);
					} catch (e) {
						throw httpErr(400, "clients.errors.bad_regex");
					}
				}
				v = v || null;
			} else {
				v =
					String(v || "")
						.trim()
						.slice(0, f.max || 255) || null;
			}
			set[f.name] = v;
		}

		if (cols.has("color_text")) set.color_text = COLOR_RE.test(b.color_text || "") ? b.color_text : "#ffffff";
		if (cols.has("color_background")) set.color_background = COLOR_RE.test(b.color_background || "") ? b.color_background : "#6c757d";
		if (cols.has("icon"))
			set.icon = String(b.icon || "")
				.trim()
				.replace(/[^a-z0-9 \-]/gi, "")
				.slice(0, 64);
		if (cols.has("active")) set.active = b.active === false || b.active === 0 || b.active === "0" ? 0 : 1;

		// Переклади: обовʼязкове поле — хоча б мовою за замовчуванням
		const i18n = b.i18n || {};
		const defLang = langs.length ? langs[0].id : 1;
		for (const f of s.lang) {
			if (f.required && lcols.has(f.name) && !String((i18n[defLang] || {})[f.name] || "").trim()) {
				throw httpErr(400, "clients.errors.setting_required_default_lang", { field: f.name, lang: langs[0] ? langs[0].name : "1" });
			}
		}

		if (cur) {
			if (cols.has("date_edit")) set.date_edit = new Date();
			await conn.query(`UPDATE ${P}${d.table} SET ? WHERE id = ?`, [set, id]);
		} else {
			const [[mx]] = await conn.query(`SELECT COALESCE(MAX(sort), 0) + 10 AS s FROM ${P}${d.table}`);
			set.sort = mx.s;
			if (cols.has("is_system")) set.is_system = 0;
			if (cols.has("date_add")) set.date_add = new Date();
			if (cols.has("date_edit")) set.date_edit = new Date();
			const [ins] = await conn.query(`INSERT INTO ${P}${d.table} SET ?`, [set]);
			id = ins.insertId;
		}

		for (const l of langs) {
			const src = i18n[l.id] || {};
			const row = {};
			for (const f of s.lang)
				if (lcols.has(f.name))
					row[f.name] = String(src[f.name] || "")
						.trim()
						.slice(0, 255);
			const [[ex]] = await conn.query(`SELECT id FROM ${P}${d.table}_lang WHERE \`${d.fk}\` = ? AND id_lang = ? LIMIT 1`, [id, l.id]);
			if (ex) await conn.query(`UPDATE ${P}${d.table}_lang SET ? WHERE id = ?`, [row, ex.id]);
			else await conn.query(`INSERT INTO ${P}${d.table}_lang SET ?`, [{ ...row, [d.fk]: id, id_lang: l.id }]);
		}

		await conn.commit();
		dict.invalidate();
		return { ok: true, id };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/** Видалити: системні й ті, що використовуються, — ні (лише вимкнути) */
async function deleteRow(key, id) {
	const { s, d } = meta(key);
	const [[cur]] = await pool.query(`SELECT * FROM ${P}${d.table} WHERE id = ?`, [id]);
	if (!cur) throw httpErr(404, "clients.errors.record_not_found");
	if (Number(cur.is_system) === 1) throw httpErr(400, "clients.errors.system_record");
	const [[u]] = await pool.query(`SELECT COUNT(*) AS n FROM ${P}${s.usage.table} WHERE \`${s.usage.col}\` = ?`, [id]);
	if (Number(u.n) > 0) throw httpErr(400, "clients.errors.in_use", { n: u.n });

	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(`DELETE FROM ${P}${d.table}_lang WHERE \`${d.fk}\` = ?`, [id]);
		await conn.query(`DELETE FROM ${P}${d.table} WHERE id = ?`, [id]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	dict.invalidate();
	return { ok: true };
}

/** Порядок після перетягування: ids у новому порядку */
async function sortRows(key, ids) {
	const { d } = meta(key);
	const list = (Array.isArray(ids) ? ids : []).map((x) => parseInt(x, 10)).filter(Boolean);
	if (!list.length) return { ok: true };
	const cases = list.map(() => "WHEN ? THEN ?").join(" ");
	const params = [];
	list.forEach((id, i) => params.push(id, (i + 1) * 10));
	await pool.query(`UPDATE ${P}${d.table} SET sort = CASE id ${cases} ELSE sort END WHERE id IN (?)`, [...params, list]);
	dict.invalidate();
	return { ok: true };
}

module.exports = { SETTINGS, describe, listRows, saveRow, deleteRow, sortRows };
