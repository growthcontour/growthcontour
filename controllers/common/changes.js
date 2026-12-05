"use strict";

/**
 * Журнал змін записів: одна стрічка з історій розділів.
 *   lead   — leads_history (зміни полів і події ліда)
 *   client — clients_history (профіль, контакти, адреси, теги…)
 *   order  — orders_status_history (статуси) + orders_events (події: документи, поля, повернення…)
 *   deal   — deals_audit_log
 * Історія товарів зберігається у файлах і має власну сторінку (Каталог → Історія змін).
 * Рядкові колонки зводяться до utf8mb4_unicode_ci (UNION без змішування колацій).
 * Кожне джерело береться не більше ніж на offset + size рядків, далі — спільне сортування за часом.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;

const SOURCES = {
	lead: (w) => ({
		sql: `SELECT _utf8mb4'lead' COLLATE utf8mb4_unicode_ci AS src, h.id, h.id_lead AS id_entity, CONVERT(l.title USING utf8mb4) COLLATE utf8mb4_unicode_ci AS entity_name, CONVERT(h.action_type USING utf8mb4) COLLATE utf8mb4_unicode_ci AS action, CONVERT(h.field_name USING utf8mb4) COLLATE utf8mb4_unicode_ci AS field, CONVERT(h.value_old USING utf8mb4) COLLATE utf8mb4_unicode_ci AS value_old, CONVERT(h.value_new USING utf8mb4) COLLATE utf8mb4_unicode_ci AS value_new, CONVERT(h.comment USING utf8mb4) COLLATE utf8mb4_unicode_ci AS note, h.id_manager AS id_user, CONVERT(h.source USING utf8mb4) COLLATE utf8mb4_unicode_ci AS source, h.date_add
		        FROM \`${P}leads_history\` h LEFT JOIN \`${P}leads\` l ON l.id = h.id_lead WHERE ${w("h.date_add", "h.id_manager")}`,
	}),
	client: (w) => ({
		sql: `SELECT _utf8mb4'client' COLLATE utf8mb4_unicode_ci AS src, h.id, h.id_client AS id_entity, CONVERT(c.display_name USING utf8mb4) COLLATE utf8mb4_unicode_ci AS entity_name, CONVERT(CONCAT(h.entity, ':', h.action) USING utf8mb4) COLLATE utf8mb4_unicode_ci AS action, CONVERT(h.field USING utf8mb4) COLLATE utf8mb4_unicode_ci AS field, CONVERT(h.value_old USING utf8mb4) COLLATE utf8mb4_unicode_ci AS value_old, CONVERT(h.value_new USING utf8mb4) COLLATE utf8mb4_unicode_ci AS value_new, NULL AS note, h.id_user, CONVERT(h.source USING utf8mb4) COLLATE utf8mb4_unicode_ci AS source, h.date_add
		        FROM \`${P}clients_history\` h LEFT JOIN \`${P}clients\` c ON c.id = h.id_client WHERE ${w("h.date_add", "h.id_user")}`,
	}),
	order_status: (w) => ({
		sql: `SELECT _utf8mb4'order' COLLATE utf8mb4_unicode_ci AS src, h.id, h.id_order AS id_entity, CONVERT(o.reference USING utf8mb4) COLLATE utf8mb4_unicode_ci AS entity_name, _utf8mb4'status' COLLATE utf8mb4_unicode_ci AS action, _utf8mb4'status' COLLATE utf8mb4_unicode_ci AS field, CONVERT(CAST(h.id_status_old AS CHAR) USING utf8mb4) COLLATE utf8mb4_unicode_ci AS value_old, CONVERT(CAST(h.id_status AS CHAR) USING utf8mb4) COLLATE utf8mb4_unicode_ci AS value_new, CONVERT(h.comment USING utf8mb4) COLLATE utf8mb4_unicode_ci AS note, h.id_user, CONVERT(h.source USING utf8mb4) COLLATE utf8mb4_unicode_ci AS source, h.date_add
		        FROM \`${P}orders_status_history\` h LEFT JOIN \`${P}orders\` o ON o.id = h.id_order WHERE ${w("h.date_add", "h.id_user")}`,
	}),
	order_event: (w) => ({
		sql: `SELECT _utf8mb4'order' COLLATE utf8mb4_unicode_ci AS src, e.id, e.id_order AS id_entity, CONVERT(o.reference USING utf8mb4) COLLATE utf8mb4_unicode_ci AS entity_name, CONVERT(e.type USING utf8mb4) COLLATE utf8mb4_unicode_ci AS action, NULL AS field, NULL AS value_old, NULL AS value_new, CONVERT(CAST(e.payload AS CHAR) USING utf8mb4) COLLATE utf8mb4_unicode_ci AS note, e.id_user, CONVERT(e.source USING utf8mb4) COLLATE utf8mb4_unicode_ci AS source, e.date_add
		        FROM \`${P}orders_events\` e LEFT JOIN \`${P}orders\` o ON o.id = e.id_order WHERE ${w("e.date_add", "e.id_user")} AND e.type NOT IN ('status_change')`,
	}),
	deal: (w) => ({
		sql: `SELECT _utf8mb4'deal' COLLATE utf8mb4_unicode_ci AS src, h.id, h.id_entity, CONVERT(d.title USING utf8mb4) COLLATE utf8mb4_unicode_ci AS entity_name, CONVERT(h.action USING utf8mb4) COLLATE utf8mb4_unicode_ci AS action, CONVERT(h.field_name USING utf8mb4) COLLATE utf8mb4_unicode_ci AS field, CONVERT(h.value_old USING utf8mb4) COLLATE utf8mb4_unicode_ci AS value_old, CONVERT(h.value_new USING utf8mb4) COLLATE utf8mb4_unicode_ci AS value_new, CONVERT(h.description USING utf8mb4) COLLATE utf8mb4_unicode_ci AS note, h.id_user, _utf8mb4'manual' COLLATE utf8mb4_unicode_ci AS source, h.date_add
		        FROM \`${P}deals_audit_log\` h LEFT JOIN \`${P}deals\` d ON d.id = h.id_entity WHERE h.entity_type = 'deal' AND ${w("h.date_add", "h.id_user")}`,
	}),
};
// Розділ фільтра → джерела
const SECTIONS = { lead: ["lead"], client: ["client"], order: ["order_status", "order_event"], deal: ["deal"] };

/** f { section, id_user, from, to, page, size } */
async function list(f) {
	const size = Math.min(100, Math.max(10, parseInt(f.size, 10) || 50));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const take = page * size + 1;
	const from = /^\d{4}-\d{2}-\d{2}$/.test(f.from || "") ? f.from + " 00:00:00" : null;
	const to = /^\d{4}-\d{2}-\d{2}$/.test(f.to || "") ? f.to + " 23:59:59" : null;
	const idUser = parseInt(f.id_user, 10) || null;
	const keys = SECTIONS[f.section] || Object.values(SECTIONS).flat();

	const parts = [];
	const params = [];
	for (const k of keys) {
		const p = [];
		const w = (dateCol, userCol) => {
			const c = ["1 = 1"];
			if (from) c.push(`${dateCol} >= ?`) && p.push(from);
			if (to) c.push(`${dateCol} <= ?`) && p.push(to);
			if (idUser) c.push(`${userCol} = ?`) && p.push(idUser);
			return c.join(" AND ");
		};
		const { sql } = SOURCES[k](w);
		parts.push(`(${sql} ORDER BY date_add DESC LIMIT ?)`);
		params.push(...p, take);
	}
	const [rows] = await pool.query(
		`SELECT x.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name
		   FROM (${parts.join(" UNION ALL ")}) x LEFT JOIN \`${P}users\` u ON u.id = x.id_user
		  ORDER BY x.date_add DESC, x.id DESC LIMIT ? OFFSET ?`,
		[...params, size + 1, (page - 1) * size]
	);
	const more = rows.length > size;
	return {
		data: rows.slice(0, size).map((r) => ({
			src: r.src,
			id_entity: Number(r.id_entity),
			entity_name: r.entity_name || "",
			action: r.action || "",
			field: r.field || "",
			value_old: r.value_old,
			value_new: r.value_new,
			note: r.note ? String(r.note).slice(0, 500) : "",
			user_name: r.user_name || "",
			source: r.source || "",
			date_add: r.date_add,
		})),
		// Tabulator (remote): наступна сторінка є, якщо прийшов зайвий рядок
		last_page: more ? page + 1 : page,
	};
}

module.exports = { list, SECTIONS };
