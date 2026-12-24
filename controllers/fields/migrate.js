"use strict";

/**
 * Одноразове перенесення полів клієнтів і угод у спільні таблиці custom_fields*.
 *   clients_field_defs, _lang, clients_field_options, _lang, clients_field_values            → entity "client"
 *   deals_custom_field, deals_custom_field_option, deals_custom_field_value                  → entity "deal"
 * Кожна сутність — в одній транзакції; після неї на старій таблиці полів ставиться коментар MARK, і вдруге вона не переноситься.
 * Старі таблиці лишаються, доки їх не видалять вручну: дані в них більше не змінюються.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const logging = require("../../logging/logging");
const types = require("./types");
const { htmlToText } = require("../../helpers/security");

const MARK = "moved to custom_fields";
const t = (name) => `\`${P}${name}\``;
const json = types.parseJson;

/** true — таблиця є і ще не перенесена */
async function pending(table) {
	const [[r]] = await pool.query(`SELECT TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [`${P}${table}`]);
	return !!r && !String(r.c || "").includes(MARK);
}

/** Код поля: латиниця, цифри, _; унікальний у межах сутності */
function codeOf(raw, id, used) {
	let base = String(raw || "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 56);
	if (!/^[a-z]/.test(base)) base = base ? `f_${base}` : `field_${id}`;
	let code = base;
	for (let n = 2; used.has(code); n++) code = `${base}_${n}`;
	used.add(code);
	return code;
}

async function addField(conn, entity, f, names) {
	const [r] = await conn.query(
		`INSERT INTO ${t("custom_fields")} (entity, code, field_type, is_required, show_in_list, searchable, restricted, settings, active, sort, date_add, date_edit) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, NOW(), NOW())`,
		[entity, f.code, f.type, f.required ? 1 : 0, f.list ? 1 : 0, JSON.stringify(f.settings), f.active ? 1 : 0, f.sort || 0]
	);
	for (const n of names) if (n.name) await conn.query(`INSERT INTO ${t("custom_fields_lang")} (id_field, id_lang, name, placeholder, hint) VALUES (?, ?, ?, ?, ?)`, [r.insertId, n.id_lang, n.name, n.placeholder || null, n.hint || null]);
	return r.insertId;
}
async function addOption(conn, idField, o, names) {
	const [r] = await conn.query(`INSERT INTO ${t("custom_fields_options")} (id_field, color, sort, active) VALUES (?, ?, ?, ?)`, [idField, /^#[0-9a-f]{6}$/i.test(o.color || "") ? o.color : "#6c757d", o.sort || 0, o.active ? 1 : 0]);
	for (const n of names) if (n.name) await conn.query(`INSERT INTO ${t("custom_fields_options_lang")} (id_option, id_lang, name) VALUES (?, ?, ?)`, [r.insertId, n.id_lang, n.name]);
	return r.insertId;
}
async function addValue(conn, entity, idEntity, idField, v) {
	await conn.query(`INSERT INTO ${t("custom_fields_values")} (entity, id_entity, id_field, value_text, value_number, value_date, id_option, value_json, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`, [
		entity, idEntity, idField, v.value_text ?? null, v.value_number ?? null, v.value_date ?? null, v.id_option ?? null, v.value_json ?? null,
	]);
}
const rows = async (q, sql, p) => (await q.query(sql, p))[0];

/* ═══ Клієнти ═══ */

async function clients(conn) {
	const defs = await rows(conn, `SELECT * FROM ${t("clients_field_defs")} ORDER BY sort, id`);
	const dl = await rows(conn, `SELECT * FROM ${t("clients_field_defs_lang")}`);
	const opts = await rows(conn, `SELECT * FROM ${t("clients_field_options")} ORDER BY sort, id`);
	const ol = await rows(conn, `SELECT * FROM ${t("clients_field_options_lang")}`);
	const used = new Set();
	const fields = new Map();
	const options = new Map();
	for (const d of defs) {
		const names = dl.filter((x) => x.id_field === d.id);
		const code = codeOf(d.code, d.id, used);
		const id = await addField(
			conn, "client",
			{ code, type: d.field_type, required: Number(d.is_required), active: Number(d.active), sort: d.sort, settings: d.applies_kind && d.applies_kind !== "all" ? { scope: d.applies_kind } : {} },
			names.some((x) => x.name) ? names : [{ id_lang: 1, name: d.code }]
		);
		fields.set(d.id, id);
		for (const o of opts.filter((x) => x.id_field === d.id)) options.set(o.id, await addOption(conn, id, { color: o.color_background, sort: o.sort, active: Number(o.active) }, ol.filter((x) => x.id_option === o.id)));
	}
	const value = (v) => ({
		...v,
		id_option: v.id_option ? options.get(v.id_option) || null : null,
		value_json: json(v.value_json) ? JSON.stringify([].concat(json(v.value_json)).map((x) => options.get(Number(x))).filter(Boolean)) : null,
	});
	for (const v of await rows(conn, `SELECT * FROM ${t("clients_field_values")}`)) if (fields.has(v.id_field)) await addValue(conn, "client", v.id_client, fields.get(v.id_field), value(v));

	// Знімки об'єднань клієнтів, які ще можна скасувати: значення полів повертаються вже в нові таблиці
	const merges = await rows(conn, `SELECT id, snapshot FROM ${t("clients_merges")} WHERE reverted_at IS NULL`);
	for (const m of merges) {
		const s = json(m.snapshot);
		if (!s || ![...(s.moved || []), ...(s.deleted || [])].some((x) => x.table === "clients_field_values")) continue;
		const known = (idField) => fields.has(Number(idField));
		s.moved = (s.moved || [])
			.filter((x) => x.table !== "clients_field_values" || known(x.where.id_field))
			.map((x) => (x.table !== "clients_field_values" ? x : { table: "custom_fields_values", where: { entity: "client", id_entity: x.where.id_client, id_field: fields.get(Number(x.where.id_field)) }, set: { id_entity: x.set.id_client } }));
		s.deleted = (s.deleted || [])
			.filter((x) => x.table !== "clients_field_values" || known(x.row.id_field))
			.map((x) => {
				if (x.table !== "clients_field_values") return x;
				const { id_client, id_field, ...rest } = x.row;
				return { table: "custom_fields_values", row: { ...value(rest), entity: "client", id_entity: id_client, id_field: fields.get(Number(id_field)) } };
			});
		await conn.query(`UPDATE ${t("clients_merges")} SET snapshot = ? WHERE id = ?`, [JSON.stringify(s), m.id]);
	}
	return fields.size;
}

/* ═══ Угоди ═══ */

const DEAL_TYPES = { text: "text", auto: "text", textarea: "textarea", editor: "textarea", number: "number", decimal: "number", date: "date", datetime: "datetime", checkbox: "boolean", select: "select", radio: "select", multiselect: "multiselect", tags: "multiselect", url: "url", email: "email", phone: "phone" };
const ymd = (v) => (v instanceof Date ? new Date(v - v.getTimezoneOffset() * 60000).toISOString() : String(v)).slice(0, 19).replace("T", " ");

async function deals(conn) {
	const [[lang]] = await conn.query(`SELECT id FROM ${t("languages")} WHERE active = 1 ORDER BY is_default DESC, sort, id LIMIT 1`);
	const idLang = lang ? lang.id : 1;
	const defs = await rows(conn, `SELECT * FROM ${t("deals_custom_field")} ORDER BY sort_order, id`);
	const opts = await rows(conn, `SELECT * FROM ${t("deals_custom_field_option")} ORDER BY active DESC, sort_order, id`);
	const vals = await rows(conn, `SELECT * FROM ${t("deals_custom_field_value")}`);
	const used = new Set();
	for (const d of defs) {
		const type = DEAL_TYPES[d.field_type] || "text";
		const mine = vals.filter((v) => v.id_custom_field === d.id);
		const lists = type === "select" || type === "multiselect";
		// Угоди зберігали назву варіанта, а не id; кожне редагування поля створювало варіанти заново — однакові назви зводимо в один
		const namesOf = (v) => (type === "select" ? [v.value_text] : [].concat(json(v.value_json) || [])).map((x) => String(x ?? "").trim()).filter(Boolean);
		const byName = new Map();
		const settings = d.id_pipeline ? { scope: String(d.id_pipeline) } : {};
		const def = String(d.default_value ?? "").trim();
		if (def && !lists && type !== "date" && type !== "datetime") {
			try {
				Object.assign(settings, types.normSettings(type, { default: type === "boolean" ? (/^(1|true|on|yes)$/i.test(def) ? "1" : "0") : def }, { code: "f" }));
			} catch {
				// Невідповідне типу значення за замовчуванням не переноситься
			}
		}
		const id = await addField(
			conn, "deal",
			{ code: codeOf(d.field_key, d.id, used), type, required: Number(d.is_required), list: Number(d.show_in_list), active: Number(d.active) && Number(d.show_in_card), sort: d.sort_order, settings },
			[{ id_lang: idLang, name: d.label || d.field_key, placeholder: d.placeholder, hint: d.hint }]
		);
		if (lists) {
			let sort = 0;
			const option = async (name, active) => {
				const key = name.toLowerCase();
				if (!byName.has(key)) byName.set(key, await addOption(conn, id, { sort: (sort += 10), active }, [{ id_lang: idLang, name: name.slice(0, 255) }]));
				return byName.get(key);
			};
			for (const o of opts.filter((x) => x.id_custom_field === d.id)) {
				const name = String(o.name || o.value || "").trim();
				if (!name) continue;
				const idOpt = await option(name, Number(o.active));
				if (o.value) byName.set(String(o.value).trim().toLowerCase(), idOpt);
			}
			// Теги вводили вільним текстом: кожен стає варіантом; значення видалених варіантів — вимкненими варіантами
			for (const v of mine) for (const n of namesOf(v)) await option(n, d.field_type === "tags");
			const preset = (type === "select" ? [def] : def.split(",")).map((x) => byName.get(x.trim().toLowerCase())).filter(Boolean);
			if (preset.length) await conn.query(`UPDATE ${t("custom_fields")} SET settings = ? WHERE id = ?`, [JSON.stringify({ ...settings, default_options: preset }), id]);
		}
		for (const v of mine) {
			const out = {};
			if (type === "select") out.id_option = byName.get((namesOf(v)[0] || "").toLowerCase()) || null;
			else if (type === "multiselect") {
				const list = [...new Set(namesOf(v).map((n) => byName.get(n.toLowerCase())))];
				if (list.length) out.value_json = JSON.stringify(list);
			} else if (type === "number") out.value_number = v.value_decimal ?? v.value_int;
			else if (type === "boolean") out.value_number = v.value_int === null ? null : Number(v.value_int) ? 1 : 0;
			else if (type === "date") out.value_date = v.value_date ? ymd(v.value_date).slice(0, 10) : null;
			else if (type === "datetime") {
				if (v.value_datetime) (out.value_text = ymd(v.value_datetime).slice(0, 16)), (out.value_date = out.value_text.slice(0, 10));
			} else out.value_text = d.field_type === "editor" && v.value_text ? htmlToText(v.value_text) : v.value_text;
			if (Object.values(out).some((x) => x !== null && x !== undefined && x !== "")) await addValue(conn, "deal", v.id_deal, id, out);
		}
	}
	return defs.length;
}

async function move(entity, table, fn) {
	if (!(await pending(table))) return;
	const conn = await pool.getConnection();
	try {
		// Кілька процесів стартують разом: переносить один, решта чекають і бачать позначку
		await conn.query("SELECT GET_LOCK(?, 120)", [`${P}fields_migrate`]);
		if (!(await pending(table))) return;
		await conn.beginTransaction();
		// Попередня спроба могла завершитись між записом і позначкою: починаємо начисто
		await conn.query(`DELETE FROM ${t("custom_fields_values")} WHERE entity = ?`, [entity]);
		await conn.query(`DELETE FROM ${t("custom_fields")} WHERE entity = ?`, [entity]);
		const n = await fn(conn);
		await conn.commit();
		await pool.query(`ALTER TABLE ${t(table)} COMMENT = '${MARK}'`);
		logging.info({ module: "fields" }, `${entity} fields moved to custom_fields: ${n}`);
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		await conn.query("SELECT RELEASE_LOCK(?)", [`${P}fields_migrate`]).catch(() => {});
		conn.release();
	}
}

async function run() {
	await move("client", "clients_field_defs", clients);
	await move("deal", "deals_custom_field", deals);
}

module.exports = { run, codeOf };
