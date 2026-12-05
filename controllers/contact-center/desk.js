"use strict";

/**
 * Контакт-центр: розподіл діалогів, SLA, оцінка якості (CSAT) і швидкі відповіді.
 * Налаштування — Контакт-центр → Налаштування (/contact-center/settings/, право contact_center.settings).
 *
 * Розподіл: новий діалог без відповідального → оператор із вибраних груп (для каналу — свої групи, інакше загальні):
 *   round_robin — по черзі, least_busy — у кого менше відкритих діалогів; лише онлайн (за бажанням) і не більше max_open.
 *   Якщо відповідальний не відповів за reassign_minutes — діалог переходить до іншого оператора.
 * SLA: кожен проміжок "клієнт написав → менеджер відповів" — рядок contact_center_sla (перша відповідь або наступна),
 *   термін з налаштувань, з урахуванням робочих годин; попередження на warn_percent і порушення — сповіщенням.
 * CSAT: діалог вирішено → клієнту питання "оцініть 1–5" (у вебчаті — власна оцінка віджета, тут не питаємо);
 *   відповідь цифрою протягом wait_hours записується в contact_center_ratings і не відкриває новий діалог.
 * Таблиці й право доступу створюються самі (як у автоматизацій).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const i18n = require("../../config/i18n/i18n");

// Тексти сповіщень — мовою системи (APP_LOCALE), як у фонових задач
const tSys = (phrase, vars) => i18n.__({ phrase, locale: process.env.APP_LOCALE || "uk" }, vars || {});

const P = config.get("configDatabase").prefix;
const T = {
	settings: `\`${P}contact_center_settings\``,
	sla: `\`${P}contact_center_sla\``,
	ratings: `\`${P}contact_center_ratings\``,
	replies: `\`${P}contact_center_quick_replies\``,
	convs: `\`${P}contact_center_conversations\``,
	contacts: `\`${P}contact_center_contacts\``,
	channels: `\`${P}contact_center_channels\``,
};
const SLUG = "contact_center.settings";
const PAGE_NAMES = { en: "Contact center settings", uk: "Налаштування контакт-центру", de: "Kontaktcenter-Einstellungen", fr: "Paramètres du centre de contact", es: "Ajustes del centro de contacto", it: "Impostazioni contact center", pt: "Configurações da central de contato", nl: "Instellingen contactcenter", pl: "Ustawienia contact center", zh: "联络中心设置", ja: "コンタクトセンター設定", ko: "컨택 센터 설정" };

const DEFAULTS = {
	routing: { mode: "off", groups: [], channels: {}, online_only: true, max_open: 0, reassign_minutes: 0 },
	sla: { enabled: false, first_minutes: 15, next_minutes: 30, warn_percent: 80, notify: "responsible", group: null, hours: { enabled: false, days: [1, 2, 3, 4, 5], from: "09:00", to: "18:00" } },
	csat: { enabled: false, channels: [], text: "", thanks: "", wait_hours: 24 },
};

/* ─── Таблиці й право ─── */

let schemaReady = null;
function ready() {
	if (!schemaReady)
		schemaReady = ensureSchema().catch((e) => {
			schemaReady = null;
			throw e;
		});
	return schemaReady;
}

async function ensureSchema() {
	const C = "COLLATE utf8mb4_unicode_ci";
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.settings} (
	  \`k\` varchar(64) ${C} NOT NULL,
	  \`v\` json NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`k\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.sla} (
	  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
	  \`id_conversation\` bigint unsigned NOT NULL,
	  \`kind\` varchar(8) ${C} NOT NULL COMMENT 'first | next',
	  \`started_at\` datetime NOT NULL COMMENT 'клієнт написав',
	  \`warn_at\` datetime DEFAULT NULL,
	  \`due_at\` datetime DEFAULT NULL,
	  \`answered_at\` datetime DEFAULT NULL,
	  \`closed_at\` datetime DEFAULT NULL COMMENT 'діалог закрито без відповіді',
	  \`id_manager\` int unsigned DEFAULT NULL COMMENT 'хто відповів (або відповідальний на момент порушення)',
	  \`warned\` tinyint(1) NOT NULL DEFAULT '0',
	  \`breached\` tinyint(1) NOT NULL DEFAULT '0',
	  PRIMARY KEY (\`id\`),
	  KEY \`idx_open\` (\`id_conversation\`,\`answered_at\`,\`closed_at\`),
	  KEY \`idx_due\` (\`answered_at\`,\`closed_at\`,\`due_at\`),
	  KEY \`idx_started\` (\`started_at\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.ratings} (
	  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
	  \`id_conversation\` bigint unsigned NOT NULL,
	  \`id_contact\` bigint unsigned NOT NULL,
	  \`id_manager\` int unsigned DEFAULT NULL,
	  \`score\` tinyint unsigned DEFAULT NULL COMMENT '1–5',
	  \`sent_at\` datetime NOT NULL,
	  \`answered_at\` datetime DEFAULT NULL,
	  PRIMARY KEY (\`id\`),
	  UNIQUE KEY \`uq_conversation\` (\`id_conversation\`),
	  KEY \`idx_contact\` (\`id_contact\`,\`score\`,\`sent_at\`),
	  KEY \`idx_manager\` (\`id_manager\`,\`answered_at\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.replies} (
	  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
	  \`title\` varchar(128) ${C} NOT NULL,
	  \`shortcut\` varchar(32) ${C} DEFAULT NULL COMMENT 'набір /shortcut у полі відповіді',
	  \`text\` text ${C} NOT NULL,
	  \`id_user\` int unsigned DEFAULT NULL COMMENT 'NULL — для всіх, інакше особиста',
	  \`sort\` int unsigned NOT NULL DEFAULT '0',
	  \`uses\` int unsigned NOT NULL DEFAULT '0',
	  \`date_add\` datetime NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  KEY \`idx_user\` (\`id_user\`,\`sort\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);

	const PG = `\`${P}users_permissions_pages\``;
	let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [SLUG]);
	if (page) return;
	const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'contact-center'`);
	await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 20)`, [SLUG, parent ? parent.id : null]);
	[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [SLUG]);
	if (!page) return;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
	await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) SELECT g.id, ?, 1, 1, 1, 1 FROM \`${P}users_groups\` g WHERE g.id = 1`, [page.id]);
	try {
		require("../authorization/authorization").invalidatePermissions();
	} catch {
		// кеш прав оновиться сам
	}
}

/* ─── Налаштування ─── */

const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};
const ids = (a) => [...new Set((Array.isArray(a) ? a : []).map((x) => parseInt(x, 10)).filter((x) => x > 0))];
const int = (v, min, max, d) => {
	const n = parseInt(v, 10);
	return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};
const time = (v, d) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)) ? String(v) : d);

let cache = null;
let cacheAt = 0;
async function settings() {
	if (cache && Date.now() - cacheAt < 30000) return cache;
	await ready();
	const [rows] = await pool.query(`SELECT k, v FROM ${T.settings} WHERE k IN ('routing', 'sla', 'csat')`);
	const out = JSON.parse(JSON.stringify(DEFAULTS));
	for (const r of rows) out[r.k] = { ...out[r.k], ...json(r.v, {}) };
	cache = out;
	cacheAt = Date.now();
	return out;
}

/** Перевірка й збереження налаштувань з форми */
async function saveSettings(b) {
	const r = b.routing || {};
	const s = b.sla || {};
	const c = b.csat || {};
	const h = s.hours || {};
	const channels = {};
	for (const [k, v] of Object.entries(r.channels || {})) {
		const g = ids(v && v.groups);
		if (parseInt(k, 10) > 0 && g.length) channels[parseInt(k, 10)] = { groups: g };
	}
	const clean = {
		routing: { mode: ["off", "round_robin", "least_busy"].includes(r.mode) ? r.mode : "off", groups: ids(r.groups), channels, online_only: !!r.online_only, max_open: int(r.max_open, 0, 1000, 0), reassign_minutes: int(r.reassign_minutes, 0, 1440, 0) },
		sla: {
			enabled: !!s.enabled,
			first_minutes: int(s.first_minutes, 1, 10080, 15),
			next_minutes: int(s.next_minutes, 1, 10080, 30),
			warn_percent: int(s.warn_percent, 10, 99, 80),
			notify: ["responsible", "group", "both"].includes(s.notify) ? s.notify : "responsible",
			group: parseInt(s.group, 10) > 0 ? parseInt(s.group, 10) : null,
			hours: { enabled: !!h.enabled, days: ids(h.days).filter((d) => d <= 7), from: time(h.from, "09:00"), to: time(h.to, "18:00") },
		},
		csat: { enabled: !!c.enabled, channels: ids(c.channels), text: String(c.text || "").trim().slice(0, 1000), thanks: String(c.thanks || "").trim().slice(0, 1000), wait_hours: int(c.wait_hours, 1, 168, 24) },
	};
	if (clean.csat.enabled && !clean.csat.text) throw Object.assign(new Error("contact_center.settings.e.csat_text"), { status: 400 });
	if ((clean.sla.notify === "group" || clean.sla.notify === "both") && clean.sla.enabled && !clean.sla.group) throw Object.assign(new Error("contact_center.settings.e.sla_group"), { status: 400 });
	await ready();
	for (const k of ["routing", "sla", "csat"]) await pool.query(`INSERT INTO ${T.settings} (k, v, date_edit) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE v = VALUES(v), date_edit = NOW()`, [k, JSON.stringify(clean[k])]);
	cache = null;
	return clean;
}

/* ─── Відправка тексту в діалог (від імені відповідального) ─── */

async function sendText(idConversation, text, idManager) {
	const [[c]] = await pool.query(
		`SELECT c.id, c.id_channel, c.id_manager, c.source_thread_id, ct.external_id, ch.type AS channel_type, ch.status AS channel_active
		   FROM ${T.convs} c JOIN ${T.contacts} ct ON ct.id = c.id_contact JOIN ${T.channels} ch ON ch.id = c.id_channel WHERE c.id = ?`,
		[idConversation]
	);
	if (!c || Number(c.channel_active) !== 1) return false;
	const type = require("./channels/index").get(c.channel_type);
	if (!type || typeof type.send !== "function") return false;
	const model = require("./model");
	const who = idManager === undefined ? c.id_manager : idManager;
	const saved = await model.addOutgoing({ id_conversation: c.id, id_manager: who || null, message: { type: "text", text }, system: true });
	const conn = await pool.getConnection();
	let result;
	try {
		result = await type.send(conn, c.id_channel, c.source_thread_id || c.external_id, { text, id_manager: who || null });
	} finally {
		conn.release();
	}
	if (result && result.ok) await model.markSent(saved.id_message, result.source_id);
	else await model.markFailed(saved.id_message, (result && result.error) || "send failed");
	return !!(result && result.ok);
}

/* ─── Розподіл ─── */

const lastPick = new Map(); // канал → останній призначений (round_robin між перезапусками — з бази)

/** Оператори для каналу: активні користувачі груп; online_only — лише онлайн; max_open — з вільним місцем */
async function candidates(idChannel, cfg, exclude) {
	const ch = cfg.channels[idChannel] || cfg.channels[String(idChannel)];
	const groups = ch && ch.groups.length ? ch.groups : cfg.groups;
	if (!groups.length) return [];
	const [rows] = await pool.query(
		`SELECT u.id,
		        (SELECT COUNT(*) FROM ${T.convs} c WHERE c.id_manager = u.id AND c.status IN ('open', 'pending')) AS open_cnt
		   FROM \`${P}users\` u JOIN \`${P}users_to_groups\` g ON g.id_user = u.id
		  WHERE u.active = 1 AND g.id_group IN (?) GROUP BY u.id ORDER BY u.id`,
		[groups]
	);
	const socket = require("../socket/socket");
	return rows.filter((r) => !(exclude || []).includes(Number(r.id)) && (!cfg.online_only || socket.isUserOnline(r.id)) && (!cfg.max_open || Number(r.open_cnt) < cfg.max_open));
}

async function pick(idChannel, cfg, exclude) {
	const list = await candidates(idChannel, cfg, exclude);
	if (!list.length) return null;
	if (cfg.mode === "least_busy") return Number(list.reduce((a, b) => (Number(b.open_cnt) < Number(a.open_cnt) ? b : a)).id);
	// По черзі: наступний після останнього призначеного в цьому каналі
	let last = lastPick.get(idChannel);
	if (last === undefined) {
		const [[r]] = await pool.query(`SELECT v FROM ${T.settings} WHERE k = ?`, ["rr:" + idChannel]);
		last = r ? Number(json(r.v, 0)) : 0;
	}
	const next = list.find((x) => Number(x.id) > last) || list[0];
	lastPick.set(idChannel, Number(next.id));
	await pool.query(`INSERT INTO ${T.settings} (k, v, date_edit) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE v = VALUES(v), date_edit = NOW()`, ["rr:" + idChannel, JSON.stringify(Number(next.id))]);
	return Number(next.id);
}

async function assign(idConversation, idManager, previous) {
	const model = require("./model");
	const realtime = require("./realtime");
	await model.assignManager(idConversation, idManager);
	if (previous) realtime.conversationRemoved(idConversation, previous);
	realtime.conversationStatus(idConversation, "assigned");
	const [[c]] = await pool.query(`SELECT c.url_token, ct.name, ct.username FROM ${T.convs} c JOIN ${T.contacts} ct ON ct.id = c.id_contact WHERE c.id = ?`, [idConversation]);
	await require("../notifications")
		.notify({
			type: "contact_center.assigned",
			channels: ["inapp", "webpush"],
			audience: { user: idManager },
			key: `cc_assigned_${idConversation}_${idManager}`,
			priority: 6,
			payload: { title: tSys("contact_center.settings.n.assigned"), name: (c && (c.name || (c.username ? "@" + c.username : ""))) || "#" + idConversation, message: "", url: c && c.url_token ? `/contact-center/chat/${c.url_token}/` : "/contact-center/" },
		})
		.catch((e) => logging.error(e));
}

/** Новий діалог без відповідального → оператор за правилами розподілу */
async function routeNew(idConversation) {
	try {
		const cfg = (await settings()).routing;
		if (cfg.mode === "off") return;
		const [[c]] = await pool.query(`SELECT id, id_channel, id_manager FROM ${T.convs} WHERE id = ?`, [idConversation]);
		if (!c || c.id_manager) return;
		const to = await pick(Number(c.id_channel), cfg);
		if (to) await assign(c.id, to, null);
	} catch (e) {
		logging.error(e);
	}
}

/* ─── Робочі години ─── */

function inHours(d, h) {
	const dow = d.getDay() === 0 ? 7 : d.getDay();
	if (!h.days.includes(dow)) return false;
	const cur = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
	return h.from <= h.to ? cur >= h.from && cur < h.to : cur >= h.from || cur < h.to;
}

/** start + minutes робочого часу (поза робочими годинами час не йде); без робочих годин — звичайні хвилини */
function addWorking(start, minutes, h) {
	if (!h || !h.enabled || !h.days.length) return new Date(start.getTime() + minutes * 60000);
	const d = new Date(start);
	d.setSeconds(0, 0);
	let left = minutes;
	for (let i = 0; i < 60 * 24 * 31 && left > 0; i++) {
		if (inHours(d, h)) left--;
		d.setMinutes(d.getMinutes() + 1);
	}
	return d;
}

/* ─── SLA ─── */

/** Вхідне повідомлення: відкрити проміжок очікування, якщо ще не відкритий */
async function onIncoming(idConversation) {
	try {
		const cfg = (await settings()).sla;
		const [[open]] = await pool.query(`SELECT id FROM ${T.sla} WHERE id_conversation = ? AND answered_at IS NULL AND closed_at IS NULL LIMIT 1`, [idConversation]);
		if (open) return;
		const [[c]] = await pool.query(`SELECT date_first_reply FROM ${T.convs} WHERE id = ?`, [idConversation]);
		const kind = c && c.date_first_reply ? "next" : "first";
		const now = new Date();
		let warnAt = null;
		let dueAt = null;
		if (cfg.enabled) {
			const minutes = kind === "first" ? cfg.first_minutes : cfg.next_minutes;
			dueAt = addWorking(now, minutes, cfg.hours);
			warnAt = addWorking(now, Math.max(1, Math.floor((minutes * cfg.warn_percent) / 100)), cfg.hours);
		}
		await pool.query(`INSERT INTO ${T.sla} (id_conversation, kind, started_at, warn_at, due_at) VALUES (?, ?, NOW(), ?, ?)`, [idConversation, kind, warnAt, dueAt]);
	} catch (e) {
		logging.error(e);
	}
}

/** Відповідь менеджера: закрити проміжок очікування */
async function onOutgoing(idConversation, idManager) {
	try {
		await ready();
		await pool.query(`UPDATE ${T.sla} SET answered_at = NOW(), id_manager = COALESCE(?, id_manager) WHERE id_conversation = ? AND answered_at IS NULL AND closed_at IS NULL`, [idManager || null, idConversation]);
	} catch (e) {
		logging.error(e);
	}
}

/** Діалог вирішено / в архіві: незакриті проміжки закриваються, CSAT — питання клієнту */
async function onStatus(idConversation, status) {
	try {
		if (status !== "resolved" && status !== "archived") return;
		await ready();
		await pool.query(`UPDATE ${T.sla} SET closed_at = NOW() WHERE id_conversation = ? AND answered_at IS NULL AND closed_at IS NULL`, [idConversation]);
		if (status === "resolved") await askRating(idConversation);
	} catch (e) {
		logging.error(e);
	}
}

/** Сповіщення про SLA: відповідальному, групі або обом */
async function slaNotify(row, cfg, level) {
	const audiences = [];
	if ((cfg.notify === "responsible" || cfg.notify === "both") && row.id_manager) audiences.push({ user: Number(row.id_manager) });
	if ((cfg.notify === "group" || cfg.notify === "both") && cfg.group) audiences.push({ group: cfg.group });
	for (const audience of audiences) {
		await require("../notifications")
			.notify({
				type: "contact_center.sla_" + level,
				channels: ["inapp", "webpush"],
				audience,
				key: `cc_sla_${level}_${row.id}_${audience.user || "g" + audience.group}`,
				priority: level === "breach" ? 8 : 6,
				payload: { title: tSys("contact_center.settings.n.sla_" + level), name: row.contact_name || "#" + row.id_conversation, message: row.last_message_text || "", url: row.url_token ? `/contact-center/chat/${row.url_token}/` : "/contact-center/", due: row.due_at },
			})
			.catch((e) => logging.error(e));
	}
}

/** Фоновий крок (ведучий, раз на хвилину): попередження й порушення SLA, перепризначення без відповіді */
async function tick() {
	const all = await settings();
	const cfg = all.sla;
	if (cfg.enabled) {
		const base = `SELECT s.*, c.id_manager AS conv_manager, c.url_token, c.last_message_text, ct.name AS contact_name
		                FROM ${T.sla} s JOIN ${T.convs} c ON c.id = s.id_conversation JOIN ${T.contacts} ct ON ct.id = c.id_contact
		               WHERE s.answered_at IS NULL AND s.closed_at IS NULL`;
		const [warn] = await pool.query(`${base} AND s.warned = 0 AND s.breached = 0 AND s.warn_at <= NOW() AND s.due_at > NOW() LIMIT 200`);
		for (const r of warn) {
			await pool.query(`UPDATE ${T.sla} SET warned = 1 WHERE id = ? AND warned = 0`, [r.id]);
			await slaNotify({ ...r, id_manager: r.conv_manager }, cfg, "warn");
		}
		const [breach] = await pool.query(`${base} AND s.breached = 0 AND s.due_at <= NOW() LIMIT 200`);
		for (const r of breach) {
			const [u] = await pool.query(`UPDATE ${T.sla} SET breached = 1, id_manager = COALESCE(id_manager, ?) WHERE id = ? AND breached = 0`, [r.conv_manager, r.id]);
			if (u.affectedRows) await slaNotify({ ...r, id_manager: r.conv_manager }, cfg, "breach");
		}
	}
	// Позначки "уже перепризначено" потрібні лише добу
	await pool.query(`DELETE FROM ${T.settings} WHERE k LIKE 'reassigned:%' AND date_edit < NOW() - INTERVAL 2 DAY`);
	// Перепризначення: відповідальний не відповів на першу репліку за reassign_minutes
	const rt = all.routing;
	if (rt.mode !== "off" && rt.reassign_minutes > 0) {
		const [rows] = await pool.query(
			`SELECT c.id, c.id_channel, c.id_manager FROM ${T.sla} s JOIN ${T.convs} c ON c.id = s.id_conversation
			  WHERE s.answered_at IS NULL AND s.closed_at IS NULL AND s.kind = 'first' AND c.id_manager IS NOT NULL AND c.status IN ('open', 'pending')
			    AND s.started_at < NOW() - INTERVAL ? MINUTE AND s.started_at > NOW() - INTERVAL 1 DAY
			    AND NOT EXISTS (SELECT 1 FROM ${T.settings} x WHERE x.k = CONCAT('reassigned:', s.id))
			  LIMIT 50`,
			[rt.reassign_minutes]
		);
		for (const r of rows) {
			const to = await pick(Number(r.id_channel), rt, [Number(r.id_manager)]);
			await pool.query(`INSERT IGNORE INTO ${T.settings} (k, v, date_edit) SELECT CONCAT('reassigned:', s.id), 'true', NOW() FROM ${T.sla} s WHERE s.id_conversation = ? AND s.answered_at IS NULL AND s.closed_at IS NULL`, [r.id]);
			if (to) await assign(r.id, to, Number(r.id_manager));
		}
	}
}

let timer = null;
function start() {
	if (timer) return;
	ready().catch((e) => logging.error(e));
	timer = setInterval(() => tick().catch((e) => logging.error(e)), 60000);
	timer.unref();
}

/* ─── CSAT ─── */

async function askRating(idConversation) {
	const cfg = (await settings()).csat;
	if (!cfg.enabled || !cfg.text) return;
	const [[c]] = await pool.query(
		`SELECT c.id, c.id_channel, c.id_contact, c.id_manager, c.date_first_reply, ch.type AS channel_type FROM ${T.convs} c JOIN ${T.channels} ch ON ch.id = c.id_channel WHERE c.id = ?`,
		[idConversation]
	);
	// Вебчат має власну оцінку у віджеті; без відповіді менеджера оцінювати нічого
	if (!c || c.channel_type === "webchat" || !c.date_first_reply) return;
	if (cfg.channels.length && !cfg.channels.includes(Number(c.id_channel))) return;
	const [r] = await pool.query(`INSERT IGNORE INTO ${T.ratings} (id_conversation, id_contact, id_manager, sent_at) VALUES (?, ?, ?, NOW())`, [c.id, c.id_contact, c.id_manager]);
	if (!r.affectedRows) return;
	await sendText(c.id, cfg.text, c.id_manager).catch((e) => logging.error(e));
	// Питання не має знову відкривати діалог: повертаємо статус "вирішено"
	await pool.query(`UPDATE ${T.convs} SET status = 'resolved', date_resolved = COALESCE(date_resolved, NOW()) WHERE id = ?`, [c.id]).catch(() => {});
}

/**
 * Вхідне повідомлення-оцінка: цифра 1–5 від контакту, якому нещодавно надіслали питання.
 * true — оцінку записано (повідомлення не створює новий діалог).
 */
async function tryRating(idChannel, externalId, text) {
	const t = String(text || "").trim();
	const m = /^([1-5])(?:\s*[⭐★*])?$/.exec(t) || /^(⭐|★){1,5}$/.exec(t);
	if (!m) return false;
	const score = /^[1-5]/.test(t) ? Number(t[0]) : [...t].length;
	const cfg = (await settings()).csat;
	if (!cfg.enabled) return false;
	const [[r]] = await pool.query(
		`SELECT r.id, r.id_conversation FROM ${T.ratings} r JOIN ${T.contacts} ct ON ct.id = r.id_contact
		  WHERE ct.id_channel = ? AND ct.external_id = ? AND r.score IS NULL AND r.sent_at > NOW() - INTERVAL ? HOUR ORDER BY r.id DESC LIMIT 1`,
		[idChannel, String(externalId), cfg.wait_hours]
	);
	if (!r) return false;
	const [u] = await pool.query(`UPDATE ${T.ratings} SET score = ?, answered_at = NOW() WHERE id = ? AND score IS NULL`, [score, r.id]);
	if (!u.affectedRows) return false;
	if (cfg.thanks) await sendText(r.id_conversation, cfg.thanks).catch((e) => logging.error(e));
	require("../automation/engine").emit("conversations", "rated", r.id_conversation, {});
	return true;
}

/** Оцінка й SLA діалогу — для сторінки діалогу */
async function forConversation(idConversation) {
	await ready();
	const [[rating]] = await pool.query(`SELECT score, sent_at, answered_at FROM ${T.ratings} WHERE id_conversation = ?`, [idConversation]);
	const [[sla]] = await pool.query(`SELECT kind, started_at, warn_at, due_at, breached FROM ${T.sla} WHERE id_conversation = ? AND answered_at IS NULL AND closed_at IS NULL ORDER BY id DESC LIMIT 1`, [idConversation]);
	return { rating: rating || null, sla: sla || null };
}

/** SLA відкритих діалогів списку — { id_conversation: { due_at, warn_at, breached } } */
async function slaFor(idsList) {
	if (!idsList.length) return {};
	await ready();
	const [rows] = await pool.query(`SELECT id_conversation, kind, started_at, warn_at, due_at, breached FROM ${T.sla} WHERE id_conversation IN (?) AND answered_at IS NULL AND closed_at IS NULL`, [idsList]);
	return Object.fromEntries(rows.map((r) => [r.id_conversation, r]));
}

/* ─── Швидкі відповіді ─── */

async function replies(idUser) {
	await ready();
	const [rows] = await pool.query(`SELECT id, title, shortcut, text, id_user, sort, uses FROM ${T.replies} WHERE id_user IS NULL OR id_user = ? ORDER BY id_user IS NULL, sort, title`, [idUser]);
	return rows;
}

async function allReplies() {
	await ready();
	const [rows] = await pool.query(`SELECT r.id, r.title, r.shortcut, r.text, r.id_user, r.sort, r.uses, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name FROM ${T.replies} r LEFT JOIN \`${P}users\` u ON u.id = r.id_user ORDER BY r.id_user IS NOT NULL, r.sort, r.title`);
	return rows;
}

/** personal — особиста відповідь idUser (може кожен), інакше спільна (лише з правом налаштувань) */
async function saveReply(b, idUser, canShared) {
	await ready();
	const title = String(b.title || "").trim().slice(0, 128);
	const text = String(b.text || "").trim().slice(0, 4000);
	const shortcut = String(b.shortcut || "")
		.trim()
		.replace(/^\//, "")
		.toLowerCase()
		.slice(0, 32);
	if (!title || !text) throw Object.assign(new Error("contact_center.settings.e.reply"), { status: 400 });
	if (shortcut && !/^[\p{L}\p{N}_-]+$/u.test(shortcut)) throw Object.assign(new Error("contact_center.settings.e.shortcut"), { status: 400 });
	const owner = b.personal || !canShared ? idUser : null;
	const id = parseInt(b.id, 10) || 0;
	if (id) {
		const [[cur]] = await pool.query(`SELECT id_user FROM ${T.replies} WHERE id = ?`, [id]);
		if (!cur || (cur.id_user === null ? !canShared : Number(cur.id_user) !== Number(idUser))) throw Object.assign(new Error("contact_center.settings.e.forbidden"), { status: 403 });
		await pool.query(`UPDATE ${T.replies} SET title = ?, shortcut = ?, text = ?, sort = ?, date_edit = NOW() WHERE id = ?`, [title, shortcut || null, text, int(b.sort, 0, 100000, 0), id]);
		return id;
	}
	const [r] = await pool.query(`INSERT INTO ${T.replies} (title, shortcut, text, id_user, sort, date_add, date_edit) VALUES (?, ?, ?, ?, ?, NOW(), NOW())`, [title, shortcut || null, text, owner, int(b.sort, 0, 100000, 0)]);
	return r.insertId;
}

async function removeReply(id, idUser, canShared) {
	await ready();
	const [[cur]] = await pool.query(`SELECT id_user FROM ${T.replies} WHERE id = ?`, [id]);
	if (!cur) return;
	if (cur.id_user === null ? !canShared : Number(cur.id_user) !== Number(idUser)) throw Object.assign(new Error("contact_center.settings.e.forbidden"), { status: 403 });
	await pool.query(`DELETE FROM ${T.replies} WHERE id = ?`, [id]);
}

async function usedReply(id) {
	await pool.query(`UPDATE ${T.replies} SET uses = uses + 1 WHERE id = ?`, [id]).catch(() => {});
}

/* ─── Статистика для сторінки налаштувань ─── */

async function stats(days = 30) {
	await ready();
	const [[sla]] = await pool.query(
		`SELECT COUNT(*) AS total, SUM(breached) AS breached, AVG(TIMESTAMPDIFF(SECOND, started_at, answered_at)) AS avg_sec,
		        AVG(CASE WHEN kind = 'first' THEN TIMESTAMPDIFF(SECOND, started_at, answered_at) END) AS avg_first_sec
		   FROM ${T.sla} WHERE started_at > NOW() - INTERVAL ? DAY AND answered_at IS NOT NULL`,
		[days]
	);
	const [[csat]] = await pool.query(`SELECT COUNT(*) AS sent, COUNT(score) AS answered, AVG(score) AS avg_score, SUM(score >= 4) AS good FROM ${T.ratings} WHERE sent_at > NOW() - INTERVAL ? DAY`, [days]);
	const [managers] = await pool.query(
		`SELECT u.id, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS name,
		        COUNT(s.id) AS answered, SUM(s.breached) AS breached, AVG(TIMESTAMPDIFF(SECOND, s.started_at, s.answered_at)) AS avg_sec,
		        (SELECT AVG(r.score) FROM ${T.ratings} r WHERE r.id_manager = u.id AND r.answered_at > NOW() - INTERVAL ? DAY) AS csat
		   FROM ${T.sla} s JOIN \`${P}users\` u ON u.id = s.id_manager
		  WHERE s.started_at > NOW() - INTERVAL ? DAY AND s.answered_at IS NOT NULL
		  GROUP BY u.id ORDER BY answered DESC LIMIT 50`,
		[days, days]
	);
	return { sla, csat, managers };
}

setImmediate(() => ready().catch((e) => logging.error({ module: "contact-center", err: e }, "desk schema")));

module.exports = { SLUG, ready, settings, saveSettings, routeNew, onIncoming, onOutgoing, onStatus, tryRating, sendText, forConversation, slaFor, replies, allReplies, saveReply, removeReply, usedReply, stats, start, tick, addWorking };