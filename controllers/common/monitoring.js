"use strict";

/**
 * Оповіщення моніторингу ("Стан системи" → вкладка "Оповіщення").
 * Ведучий процес раз на хвилину перевіряє стан (ті самі правила, що й попередження на вкладці "Огляд")
 * і надсилає сповіщення лише при ПОЯВІ проблеми; коли проблема зникла — сповіщення "Відновлено" (якщо ввімкнено).
 * Повтор тієї самої проблеми, що триває, — не частіше ніж раз на MONITOR_REPEAT_MIN хвилин (0 — без повторів).
 *
 * Отримувачі — у наявній notif_recipients (scope system.monitoring), як сповіщення каталогу:
 * у options кожного отримувача — які події він отримує і якими каналами (крім сповіщення в системі — email, push).
 * Telegram: спільний чат MONITOR_TELEGRAM_CHAT_ID (бот TELEGRAM_BOT_TOKEN або MONITOR_TELEGRAM_BOT_TOKEN) — усі проблеми одним повідомленням.
 * Пороги — з .env (MONITOR_*), значення за замовчуванням збігаються з попередженнями сторінки.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const i18n = require("../../config/i18n/i18n");
const logging = require("../../logging/logging");
const metrics = require("../../logging/metrics");
const notifications = require("../notifications/index");
const system = require("./system");

const P = config.get("configDatabase").prefix;
const SCOPE = "system.monitoring";
const SCOPE_REF = "0";
const EVENTS = ["errors", "queues", "database", "performance", "resources", "security", "integrity", "quotas", "recovered"];
// Нові в 0.0.0.8 події: отримувачі, збережені раніше, отримують їх, доки не вимкнуть явно
const DEFAULT_ON = new Set(["security", "integrity", "quotas"]);
const wants = (o, e) => (o[e] === undefined ? DEFAULT_ON.has(e) : !!o[e]);
const CHANNELS = ["email", "webpush"];
const LOCALE = process.env.APP_LOCALE || "uk";
// Тексти сторінки "Стан системи" мають заповнювачі %n / %q (їх заповнює і сторінка) — підставляємо так само
const t = (phrase, vars) => String(i18n.__({ phrase, locale: LOCALE }, vars || {})).replace(/%(\w+)/g, (m, k) => (vars && vars[k] !== undefined ? vars[k] : m));

const num = (name, def) => {
	const v = Number(process.env[name]);
	return Number.isFinite(v) && v >= 0 ? v : def;
};
/** Пороги (показуються на вкладці, змінюються в .env) */
function thresholds() {
	return {
		disk_pct: num("MONITOR_DISK_PCT", 90),
		memory_pct: num("MONITOR_MEMORY_PCT", 90),
		loop_ms: num("MONITOR_LOOP_MS", 200),
		db_ms: num("MONITOR_DB_MS", 1000),
		queue_stuck_min: num("MONITOR_QUEUE_STUCK_MIN", 15),
		err5_15m: num("MONITOR_5XX_15MIN", 20),
		login_fails_15m: num("MONITOR_LOGIN_FAILS_15MIN", 30),
		login_fails_ip_15m: num("MONITOR_LOGIN_FAILS_IP_15MIN", 10),
		repeat_min: num("MONITOR_REPEAT_MIN", 360),
	};
}

/* ═══ ОТРИМУВАЧІ ═══ */

async function getRecipients(idLang) {
	const rows = await notifications.recipients.list(SCOPE, SCOPE_REF, idLang);
	return rows.map((r) => {
		const o = r.options || {};
		const events = {};
		EVENTS.forEach((e) => (events[e] = wants(o, e)));
		const channels = {};
		CHANNELS.forEach((c) => (channels[c] = !!o["ch_" + c]));
		return { kind: r.kind, ref: r.ref, name: r.name, events, channels };
	});
}

async function saveRecipients(body) {
	const list = (Array.isArray(body && body.recipients) ? body.recipients : [])
		.filter((r) => r && ["user", "group"].includes(r.kind) && /^\d{1,10}$/.test(String(r.ref)))
		.slice(0, 100)
		.map((r) => {
			const item = { kind: r.kind, ref: String(r.ref) };
			EVENTS.forEach((e) => (item[e] = !!(r.events && r.events[e])));
			CHANNELS.forEach((c) => (item["ch_" + c] = !!(r.channels && r.channels[c])));
			return item;
		});
	await notifications.recipients.save(null, SCOPE, SCOPE_REF, list);
	return { ok: true };
}

/** Спільний Telegram-чат для оповіщень (необов'язково) */
const tgChat = () => String(process.env.MONITOR_TELEGRAM_CHAT_ID || "").trim();
async function telegram(payload) {
	const chat = tgChat();
	const token = process.env.MONITOR_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
	if (!chat || !token) return false;
	const esc = (v) => String(v || "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
	const url = String(process.env.APP_URL || "").replace(/\/+$/, "") + "/settings/system/";
	const r = await require("../notifications/channels/telegram").call(token, "sendMessage", { chat_id: chat, parse_mode: "HTML", disable_web_page_preview: true, text: `<b>${esc(payload.title)}</b>\n${esc(payload.message)}\n${esc(url)}`.slice(0, 4000) });
	if (!r.ok) logging.warn({ module: "monitoring", err: r.description }, "telegram");
	return !!r.ok;
}

/** Надіслати кожному отримувачу, у якого ввімкнена подія, його каналами (+ спільний Telegram-чат) */
async function send(event, payload) {
	await telegram(payload).catch((e) => logging.error(e));
	const rows = await notifications.recipients.list(SCOPE, SCOPE_REF);
	let sent = 0;
	for (const r of rows) {
		const o = r.options || {};
		if (!wants(o, event)) continue;
		const channels = ["inapp", ...CHANNELS.filter((c) => o["ch_" + c])];
		const audience = { [r.kind]: r.ref };
		await notifications
			.notify({
				type: "system.monitoring." + event,
				audience,
				channels,
				priority: event === "recovered" ? 5 : 9,
				payload: { name: "Growth Contour", url: "/settings/system/", subject: payload.title, ...payload, at: new Date().toISOString() },
			})
			.catch((e) => logging.error(e));
		sent++;
	}
	return sent;
}

/* ═══ ПЕРЕВІРКИ ═══ */

/**
 * Поточні проблеми: Map ключ → { event, title, message }.
 * Ключ стабільний, поки триває та сама проблема (напр. "queue_failed:orders_inbox").
 */
async function checks() {
	const th = thresholds();
	const out = new Map();
	const add = (key, event, title, message) => out.set(key, { event, title, message: message || "" });

	// База: відгук і доступність
	const t0 = Date.now();
	try {
		await pool.query("SELECT 1");
		const ms = Date.now() - t0;
		if (th.db_ms && ms > th.db_ms) add("db_slow", "database", t("system.mon.p.db_slow", { n: ms }));
	} catch (e) {
		add("db_down", "database", t("system.mon.p.db_down"), e.message);
		return out; // без бази решта перевірок не має сенсу
	}

	// Пул з'єднань
	const perf = metrics.snapshot();
	for (const [name, st] of Object.entries(perf.pools || {})) if (st && st.queue) add("pool:" + name, "database", t("system.a_pool", { n: st.queue }));

	// Event loop і збої 5xx за 15 хвилин (метрики процесу-ведучого)
	if (th.loop_ms && perf.loop.p99 > th.loop_ms) add("loop", "performance", t("system.a_loop", { n: perf.loop.p99 }));
	const err5 = (perf.minutes || []).slice(-15).reduce((s, m) => s + (m.err5 || 0), 0);
	if (th.err5_15m && err5 >= th.err5_15m) add("err5", "performance", t("system.mon.p.err5", { n: err5 }));

	// Ресурси сервера
	const ov = await system.overview().catch(() => null);
	if (ov) {
		const s = ov.server;
		const memPct = s.mem_total ? Math.round(((s.mem_total - s.mem_free) / s.mem_total) * 100) : 0;
		if (th.memory_pct && memPct > th.memory_pct) add("memory", "resources", t("system.a_memory", { n: memPct }));
		if (s.disk && s.disk.total) {
			const diskPct = Math.round(((s.disk.total - s.disk.free) / s.disk.total) * 100);
			if (th.disk_pct && diskPct > th.disk_pct) add("disk", "resources", t("system.a_disk", { n: diskPct }));
		}
	}

	// Черги: невдалі й завислі записи
	const qs = await system.queues().catch(() => []);
	for (const q of qs) {
		if (!q.exists) continue;
		const name = t("system.q." + q.key);
		if (q.failed) add("queue_failed:" + q.key, "queues", t("system.mon.p.queue_failed", { q: name, n: q.failed }));
		if (th.queue_stuck_min && q.pending && q.pending_age_min > th.queue_stuck_min) add("queue_stuck:" + q.key, "queues", t("system.a_stuck", { q: name, n: q.pending_age_min }));
	}

	// Нові помилки: кожна нова група — окрема проблема, доки її не позначили виправленою / ігнорованою
	try {
		const [rows] = await pool.query(`SELECT id, module, message, count FROM ${P}system_errors WHERE status = 'open' ORDER BY id DESC LIMIT 20`);
		for (const r of rows) add("error:" + r.id, "errors", t("system.mon.p.error", { m: r.module }), `${String(r.message).slice(0, 300)} (×${r.count})`);
	} catch {
		// таблиці помилок ще немає — помилки лише у файлах
	}

	// Безпека: потік невдалих входів (підбір пароля) — усього й з однієї адреси
	try {
		const f = await require("../security/log").failedLogins(15);
		if (th.login_fails_15m && f.total >= th.login_fails_15m) add("login_fails", "security", t("system.mon.p.login_fails", { n: f.total }));
		if (th.login_fails_ip_15m && f.ip_count >= th.login_fails_ip_15m) add("login_fails_ip:" + f.ip, "security", t("system.mon.p.login_fails_ip", { n: f.ip_count, ip: f.ip }));
	} catch (e) {
		logging.error(e);
	}

	// Цілісність: змінені / відсутні / зайві файли й розбіжності схеми бази за останньою перевіркою
	try {
		const st = require("./integrity").status();
		if (st && st.files && st.files.modified.length + st.files.missing.length + st.files.unexpected.length)
			add("integrity_files", "integrity", t("system.mon.p.integrity_files", { n: st.files.modified.length + st.files.missing.length + st.files.unexpected.length }), [...st.files.modified, ...st.files.missing, ...st.files.unexpected].slice(0, 10).join("\n"));
		if (st && st.db && st.db.errors.length) add("integrity_db", "integrity", t("system.mon.p.integrity_db", { n: st.db.errors.length }), st.db.errors.slice(0, 10).join("\n"));
		if (st && st.manifest === false) add("integrity_manifest", "integrity", t("system.mon.p.integrity_manifest"));
	} catch (e) {
		logging.error(e);
	}

	// Квоти установки (QUOTA_* у .env): використано 90% і більше
	try {
		for (const q of await require("./quotas").usage()) {
			if (q.limit && q.used >= q.limit * 0.9) add("quota:" + q.key, "quotas", t("system.mon.p.quota", { q: t("system.quota." + q.key), n: q.used, m: q.limit }));
		}
	} catch (e) {
		logging.error(e);
	}
	return out;
}

/* ═══ ЦИКЛ ═══ */

// Активні проблеми ведучого: ключ → { event, title, since, notified_at }. Після перезапуску — з нуля (нагадає один раз)
const active = new Map();

async function tick() {
	const th = thresholds();
	const now = Date.now();
	const current = await checks();
	const fresh = [];
	for (const [key, p] of current) {
		const a = active.get(key);
		if (!a) {
			active.set(key, { ...p, since: now, notified_at: now });
			fresh.push(p);
		} else if (th.repeat_min && now - a.notified_at > th.repeat_min * 60e3) {
			a.notified_at = now;
			fresh.push({ ...p, title: t("system.mon.still", { t: p.title }) });
		}
	}
	const gone = [];
	for (const [key, a] of active) {
		if (current.has(key)) continue;
		active.delete(key);
		gone.push(a);
	}
	// Дайджест: одне сповіщення на тип події за хвилину
	const byEvent = new Map();
	for (const p of fresh) {
		if (!byEvent.has(p.event)) byEvent.set(p.event, []);
		byEvent.get(p.event).push(p);
	}
	for (const [event, list] of byEvent) {
		await send(event, {
			title: list.length === 1 ? list[0].title : t("system.mon.n." + event, { n: list.length }),
			message: list.map((p) => (list.length === 1 ? p.message : p.title + (p.message ? " — " + p.message : ""))).filter(Boolean).join("\n").slice(0, 1500),
		});
	}
	if (gone.length) {
		await send("recovered", { title: t("system.mon.recovered", { n: gone.length }), message: gone.map((p) => p.title).join("\n").slice(0, 1500) });
	}
	return { problems: current.size, sent: byEvent.size + (gone.length ? 1 : 0) };
}

/**
 * Для вкладки: поточні проблеми (перевірка зараз, у будь-якому процесі), надіслані оповіщення
 * (з notif_events — одна подія на розсилку, без дублів за отримувачами) і пороги.
 */
async function state() {
	const current = await checks();
	const [rows] = await pool.query(
		`SELECT MIN(created_at) AS at, event_type,
		        JSON_UNQUOTE(JSON_EXTRACT(payload, '$.title')) AS title,
		        JSON_UNQUOTE(JSON_EXTRACT(payload, '$.message')) AS message,
		        COUNT(*) AS recipients
		   FROM ${P}notif_events
		  WHERE event_type LIKE 'system.monitoring.%' AND created_at > NOW() - INTERVAL 30 DAY
		  GROUP BY event_type, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.at')), title, message
		  ORDER BY at DESC LIMIT 200`
	);
	return {
		current: [...current.entries()].map(([key, p]) => ({ key, event: p.event, title: p.title, message: p.message })),
		history: rows.map((r) => ({ at: r.at, event: String(r.event_type).replace("system.monitoring.", ""), title: r.title || "", message: r.message || "", recipients: Number(r.recipients) })),
		thresholds: thresholds(),
		telegram: !!tgChat(),
	};
}

/** Тестове сповіщення всім отримувачам (усіма їхніми каналами) */
async function test() {
	const rows = await notifications.recipients.list(SCOPE, SCOPE_REF);
	const tg = await telegram({ title: t("system.mon.test_title"), message: t("system.mon.test_message") }).catch(() => false);
	for (const r of rows) {
		const o = r.options || {};
		await notifications
			.notify({
				type: "system.monitoring.test",
				audience: { [r.kind]: r.ref },
				channels: ["inapp", ...CHANNELS.filter((c) => o["ch_" + c])],
				payload: { name: "Growth Contour", title: t("system.mon.test_title"), subject: t("system.mon.test_title"), message: t("system.mon.test_message"), url: "/settings/system/", at: new Date().toISOString() },
			})
			.catch((e) => logging.error(e));
	}
	return { sent: rows.length + (tg ? 1 : 0) };
}

/** Разове оповіщення поза циклом перевірок (журнал безпеки, перевірка цілісності): лише отримувачам цієї події */
const alert = (event, payload) => send(event, payload);

module.exports = { EVENTS, CHANNELS, getRecipients, saveRecipients, checks, tick, state, test, thresholds, alert };
