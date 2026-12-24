"use strict";

/**
 * Угоди без руху ("протухають").
 *
 * Поріг — у налаштуваннях стадії (deals_stage.rotting_days, Угоди → Налаштування → Стадії); стадії без порогу не перевіряються.
 * Останній рух угоди — найпізніше з: створення, зміна стадії, активність (додана чи змінена), задача угоди
 *   (створена, змінена, виконана), дія користувача в історії угоди. Системні перерахунки рухом не вважаються.
 * Щогодини для відкритих угод: deals.rotting_days — днів без руху, deals.is_rotting — поріг перевищено (без зміни date_edit).
 * Сповіщення (у системі й push): відповідальному — коли угода вперше перейшла поріг; його керівнику (users.id_manager) —
 *   коли без руху вдвічі довше за поріг. Ключ сповіщення містить дату останнього руху: після нового руху й нового простою
 *   сповіщення прийде знову, а повторів для того самого простою немає.
 * Для дій на простій є тригер автоматизацій "Без змін N днів".
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const i18n = require("../../config/i18n/i18n");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const LOCALE = process.env.APP_LOCALE || "uk";
const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});

async function run() {
	const [rows] = await pool.query(
		`SELECT x.id, x.title, x.deal_number, x.id_user, x.is_rotting, x.threshold, x.touch, u.id_manager AS id_head,
		        DATEDIFF(NOW(), x.touch) AS idle
		   FROM (
		     SELECT d.id, d.title, d.deal_number, d.id_user, d.is_rotting, s.rotting_days AS threshold,
		            GREATEST(
		              COALESCE(d.date_stage_changed, d.date_add), d.date_add,
		              COALESCE((SELECT MAX(a.date_edit) FROM \`${P}deals_activity\` a WHERE a.id_deal = d.id AND a.active = 1), d.date_add),
		              COALESCE((SELECT MAX(GREATEST(t.date_edit, COALESCE(t.date_done, t.date_edit))) FROM \`${P}tasks\` t WHERE t.ref_type = 'deal' AND t.ref_id = d.id), d.date_add),
		              COALESCE((SELECT MAX(l.date_add) FROM \`${P}deals_audit_log\` l WHERE l.id_entity = d.id AND l.entity_type = 'deal' AND l.id_user IS NOT NULL), d.date_add)
		            ) AS touch
		       FROM \`${P}deals\` d JOIN \`${P}deals_stage\` s ON s.id = d.id_stage AND s.stage_type = 'open'
		      WHERE d.active = 1
		   ) x
		   LEFT JOIN \`${P}users\` u ON u.id = x.id_user`
	);
	let fresh = 0;
	const set = { on: [], off: [] };
	for (const r of rows) {
		const idle = Math.max(0, Number(r.idle) || 0);
		const limit = Number(r.threshold) || 0;
		const rotting = limit > 0 && idle >= limit;
		await pool.query(`UPDATE \`${P}deals\` SET is_rotting = ?, rotting_days = ? WHERE id = ? AND (is_rotting <> ? OR rotting_days <> ?)`, [rotting ? 1 : 0, idle, r.id, rotting ? 1 : 0, idle]);
		(rotting ? set.on : set.off).push(r.id);
		if (!rotting) continue;
		const touch = new Date(r.touch).toISOString().slice(0, 10);
		const name = (r.deal_number ? r.deal_number + " · " : "") + (r.title || "#" + r.id);
		const payload = { title: tSys("deals.rotting.n_title", { days: String(idle) }), message: name, url: `/deals/${r.id}/`, date: new Date().toISOString() };
		if (!Number(r.is_rotting)) fresh++;
		if (r.id_user) notify(r.id_user, `deals_rotting_${r.id}_${touch}`, payload);
		if (r.id_head && idle >= limit * 2) notify(r.id_head, `deals_rotting_head_${r.id}_${touch}`, { ...payload, title: tSys("deals.rotting.n_head", { days: String(idle) }) });
	}
	// Закриті угоди не "протухають"
	await pool.query(
		`UPDATE \`${P}deals\` d JOIN \`${P}deals_stage\` s ON s.id = d.id_stage AND s.stage_type <> 'open' SET d.is_rotting = 0 WHERE d.is_rotting = 1`
	);
	return { checked: rows.length, rotting: set.on.length, fresh };
}

function notify(idUser, key, payload) {
	Promise.resolve(
		require("../notifications").notify({ type: "deals.rotting", channels: ["inapp", "webpush"], audience: { user: Number(idUser) }, key, priority: 6, payload })
	).catch((e) => logging.error(e));
}

module.exports = { run };
