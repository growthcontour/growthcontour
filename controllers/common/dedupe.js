"use strict";

/**
 * Дублікати з автоматичним злиттям (клієнти й ліди). Налаштування — таблиця <prefix>settings_dedupe (ключ = розділ).
 *
 * Клієнти (key "clients"):
 *   - щоденний пошук пар: однаковий телефон або email (clients_contact_points.value_normalized) — 90,
 *     однаковий ідентифікатор (податковий код тощо, clients_identifiers.value_normalized) — 100;
 *     пари пишуться в clients_duplicate_candidates (як і при створенні клієнта); відхилені менеджером не воскрешаються;
 *   - автозлиття (якщо увімкнено): пари зі статусом pending і впевненістю ≥ min_score.
 *     Основний — клієнт з більшою кількістю замовлень, за рівності — старший. Злиття звичайне (controllers/clients/merge.js),
 *     тож його видно в історії й можна скасувати на сторінці дублів.
 * Ліди (key "leads"):
 *   - автозлиття (якщо увімкнено): новий лід, позначений дублем за телефоном / email (controllers/leads/dupes.js),
 *     зливається в старіший, якщо той не в кошику, не конвертований і створений не раніше ніж window_days днів тому.
 *     Значення полів — з основного; порожні поля й контакти доповнюються з нового; нотатки об'єднуються.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const DEF = { clients: { enabled: 0, min_score: 100, window_days: 0 }, leads: { enabled: 0, min_score: 0, window_days: 30 } };

async function get(key) {
	const [[r]] = await pool.query(`SELECT enabled, min_score, window_days, date_edit FROM \`${P}settings_dedupe\` WHERE setting_key = ?`, [key]);
	return { ...DEF[key], ...(r || {}), enabled: r ? Number(r.enabled) : DEF[key].enabled };
}

async function save(key, b, idUser) {
	if (!DEF[key]) throw Object.assign(new Error("Not found"), { status: 404 });
	const enabled = b.enabled === true || b.enabled === 1 || b.enabled === "1" ? 1 : 0;
	const min = [90, 100].includes(Number(b.min_score)) ? Number(b.min_score) : DEF[key].min_score;
	const days = Math.max(1, Math.min(365, parseInt(b.window_days, 10) || DEF[key].window_days || 30));
	await pool.query(
		`INSERT INTO \`${P}settings_dedupe\` (setting_key, enabled, min_score, window_days, id_user, date_edit) VALUES (?, ?, ?, ?, ?, NOW())
		 ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), min_score = VALUES(min_score), window_days = VALUES(window_days), id_user = VALUES(id_user), date_edit = NOW()`,
		[key, enabled, key === "clients" ? min : 0, key === "leads" ? days : 0, idUser || null]
	);
	return { ok: true, ...(await get(key)) };
}

/* ═══ Клієнти ═══ */

/** Пари клієнтів з однаковими контактами / ідентифікаторами → кандидати на перевірку */
async function scanClients() {
	const live = (a) => `${a}.deleted_at IS NULL AND ${a}.id_merged_into IS NULL`;
	const [byContact] = await pool.query(
		`SELECT LEAST(x.id_client, y.id_client) AS a, GREATEST(x.id_client, y.id_client) AS b, ct.code
		   FROM \`${P}clients_contact_points\` x
		   JOIN \`${P}clients_contact_points\` y ON y.value_normalized = x.value_normalized AND y.id_contact_type = x.id_contact_type AND y.id_client > x.id_client
		   JOIN \`${P}clients_contact_types\` ct ON ct.id = x.id_contact_type AND ct.code IN ('phone', 'email')
		   JOIN \`${P}clients\` ca ON ca.id = x.id_client AND ${live("ca")}
		   JOIN \`${P}clients\` cb ON cb.id = y.id_client AND ${live("cb")}
		  WHERE x.value_normalized <> '' AND x.is_valid = 1
		  LIMIT 5000`
	);
	const [byIdent] = await pool.query(
		`SELECT LEAST(x.id_client, y.id_client) AS a, GREATEST(x.id_client, y.id_client) AS b, 'identifier' AS code
		   FROM \`${P}clients_identifiers\` x
		   JOIN \`${P}clients_identifiers\` y ON y.value_normalized = x.value_normalized AND y.id_identifier_type = x.id_identifier_type AND y.id_client > x.id_client
		   JOIN \`${P}clients\` ca ON ca.id = x.id_client AND ${live("ca")}
		   JOIN \`${P}clients\` cb ON cb.id = y.id_client AND ${live("cb")}
		  WHERE x.value_normalized <> ''
		  LIMIT 5000`
	);
	const pairs = new Map();
	for (const r of [...byContact, ...byIdent]) {
		const k = r.a + ":" + r.b;
		const p = pairs.get(k) || { a: r.a, b: r.b, score: 0, reasons: [] };
		p.score = Math.max(p.score, r.code === "identifier" ? 100 : 90);
		const why = r.code === "identifier" ? "same_identifier" : "same_" + r.code;
		if (!p.reasons.includes(why)) p.reasons.push(why);
		pairs.set(k, p);
	}
	for (const p of pairs.values()) {
		await pool.query(
			`INSERT INTO \`${P}clients_duplicate_candidates\` (id_client_a, id_client_b, score, reasons, status, date_add)
			 VALUES (?, ?, ?, CAST(? AS JSON), 'pending', NOW())
			 ON DUPLICATE KEY UPDATE score = IF(status = 'pending', GREATEST(score, VALUES(score)), score), reasons = IF(status = 'pending', VALUES(reasons), reasons)`,
			[p.a, p.b, p.score, JSON.stringify(p.reasons)]
		);
	}
	return pairs.size;
}

async function autoMergeClients(cfg) {
	const [rows] = await pool.query(
		`SELECT d.id_client_a AS a, d.id_client_b AS b,
		        (SELECT COUNT(*) FROM \`${P}orders\` o WHERE o.id_client = d.id_client_a) AS oa,
		        (SELECT COUNT(*) FROM \`${P}orders\` o WHERE o.id_client = d.id_client_b) AS ob
		   FROM \`${P}clients_duplicate_candidates\` d
		   JOIN \`${P}clients\` a ON a.id = d.id_client_a AND a.deleted_at IS NULL AND a.id_merged_into IS NULL
		   JOIN \`${P}clients\` b ON b.id = d.id_client_b AND b.deleted_at IS NULL AND b.id_merged_into IS NULL
		  WHERE d.status = 'pending' AND d.score >= ?
		  ORDER BY d.score DESC, d.id LIMIT 200`,
		[cfg.min_score]
	);
	const merge = require("../clients/merge");
	const gone = new Set();
	let n = 0;
	for (const r of rows) {
		if (gone.has(r.a) || gone.has(r.b)) continue;
		const [w, l] = Number(r.ob) > Number(r.oa) ? [r.b, r.a] : [r.a, r.b];
		try {
			await merge.mergeClients(w, l, { idUser: null });
			gone.add(l);
			n++;
		} catch (e) {
			logging.error(e);
		}
	}
	return n;
}

/* ═══ Ліди ═══ */

async function autoMergeLeads(cfg) {
	const [rows] = await pool.query(
		`SELECT l.id, l.id_duplicate_of AS main
		   FROM \`${P}leads\` l
		   JOIN \`${P}leads\` m ON m.id = l.id_duplicate_of AND m.deleted_at IS NULL AND m.is_converted = 0 AND m.date_add >= NOW() - INTERVAL ? DAY
		  WHERE l.deleted_at IS NULL AND l.is_duplicate = 1 AND l.duplicate_method IN ('phone', 'email') AND l.is_converted = 0
		  ORDER BY l.id LIMIT 200`,
		[cfg.window_days]
	);
	const dupes = require("../leads/dupes");
	const sys = { user: { id: null, userId: null, id_lang: 1, permissions: {} }, ip: null, system: true, __: (k) => k };
	let n = 0;
	for (const r of rows) {
		try {
			await dupes.merge(sys, Number(r.main), Number(r.id), { note: "both" }, null, { system: true });
			n++;
		} catch (e) {
			if (!e.status) logging.error(e);
		}
	}
	return n;
}

/** Фонова задача: пошук пар клієнтів, автозлиття клієнтів і лідів (за налаштуваннями) */
async function run({ scan = true } = {}) {
	const out = { pairs: 0, clients: 0, leads: 0 };
	try {
		if (scan) out.pairs = await scanClients();
		const c = await get("clients");
		if (c.enabled) out.clients = await autoMergeClients(c);
	} catch (e) {
		logging.error(e);
	}
	try {
		const l = await get("leads");
		if (l.enabled) out.leads = await autoMergeLeads(l);
	} catch (e) {
		logging.error(e);
	}
	return out;
}

module.exports = { get, save, run, scanClients };
