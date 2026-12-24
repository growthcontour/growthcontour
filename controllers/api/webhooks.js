"use strict";

/**
 * Вихідні вебхуки публічного API: події всіх розділів (ті самі, що в автоматизаціях: orders.new, leads.stage_enter,
 * conversations.message_in, carts.recovered, clients.created …) → POST на адресу клієнта.
 *
 * Підписка: список подій ("orders.new", "orders.*" або "*"). Тіло — JSON { id, event, created_at, data };
 * заголовки X-GC-Event, X-GC-Delivery, X-GC-Timestamp і X-GC-Signature = "sha256=" + HMAC-SHA256(секрет, timestamp + "." + тіло).
 * Доставка — черга api_webhooks_deliveries (ведучий процес): 2xx — успіх; інакше повтори через 1, 5, 15, 60, 180 хв,
 * після 6-ї спроби — failed; 20 невдач поспіль — вебхук вимикається. Адреси внутрішньої мережі заборонені.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const logging = require("../../logging/logging");
const enc = require("../../helpers/crypto");
const { T, ready } = require("./keys");
const { safeFetch } = require("../../helpers/security");
const quotas = require("../common/quotas");

const BACKOFF_MIN = [1, 5, 15, 60, 180];
const MAX_ATTEMPTS = 6;
const DISABLE_AFTER = 20;
const TIMEOUT_MS = 10000;

const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};
const httpErr = (status, message) => Object.assign(new Error(message), { status });

/** Усі події: з описів сутностей рушія автоматизацій (крім "idle" — це перевірка за часом, а не подія) */
function events() {
	const engine = require("../automation/engine");
	return Object.values(engine.providers).flatMap((p) => p.events.filter((e) => e.key !== "idle").map((e) => p.key + "." + e.key));
}

/* ─── Керування ─── */

async function list() {
	await ready();
	const [rows] = await pool.query(
		`SELECT h.id, h.name, h.url, h.events, h.status, h.failures, h.last_ok_at, h.last_error, h.date_add,
		        (SELECT COUNT(*) FROM ${T.deliveries} d WHERE d.id_webhook = h.id AND d.status = 'pending') AS pending
		   FROM ${T.hooks} h ORDER BY h.id DESC`
	);
	const q = await quotas.forList("webhook", rows.map((r) => r.id));
	return rows.map((r) => ({ ...r, events: json(r.events, []), ...(q.get(Number(r.id)) || {}) }));
}

async function save(b, idUser) {
	await ready();
	const name = String(b.name || "").trim().slice(0, 128);
	const url = String(b.url || "").trim().slice(0, 1000);
	if (!name) throw httpErr(400, "api.e.name");
	const bad = await require("../leads/webhooks").checkUrl(url);
	if (bad) throw httpErr(400, "api.e.url_" + bad);
	const all = events();
	const evs = (Array.isArray(b.events) ? b.events : []).filter((e) => e === "*" || all.includes(e) || (/^[a-z_]+\.\*$/.test(e) && all.some((x) => x.startsWith(e.slice(0, -1)))));
	if (!evs.length) throw httpErr(400, "api.e.events");
	const status = b.status === "disabled" ? "disabled" : "active";
	const id = parseInt(b.id, 10) || 0;
	const secret = String(b.secret || "").trim();
	let s = null;
	if (secret) {
		const e = enc.encrypt(secret.slice(0, 200));
		s = [e.cipher, e.iv, e.tag];
	}
	if (id) {
		await pool.query(`UPDATE ${T.hooks} SET name = ?, url = ?, events = ?, status = ?, failures = IF(? = 'active', 0, failures), date_edit = NOW() WHERE id = ?`, [name, url, JSON.stringify(evs), status, status, id]);
		if (s) await pool.query(`UPDATE ${T.hooks} SET secret_c = ?, secret_i = ?, secret_t = ? WHERE id = ?`, [...s, id]);
		if (b.quota_day !== undefined) await quotas.setLimit("webhook", id, b.quota_day);
		cacheAt = 0;
		return { id };
	}
	// Секрет для підпису: заданий або згенерований — показується один раз
	const raw = secret || "whsec_" + crypto.randomBytes(24).toString("base64url");
	const e = enc.encrypt(raw);
	const [r] = await pool.query(`INSERT INTO ${T.hooks} (name, url, events, secret_c, secret_i, secret_t, status, id_user_add, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`, [
		name,
		url,
		JSON.stringify(evs),
		e.cipher,
		e.iv,
		e.tag,
		status,
		idUser,
	]);
	if (b.quota_day !== undefined) await quotas.setLimit("webhook", r.insertId, b.quota_day);
	cacheAt = 0;
	return { id: r.insertId, secret: secret ? null : raw };
}

async function remove(id) {
	await ready();
	await pool.query(`DELETE FROM ${T.deliveries} WHERE id_webhook = ?`, [id]);
	await pool.query(`DELETE FROM ${T.hooks} WHERE id = ?`, [id]);
	cacheAt = 0;
}

async function deliveries(id, limit = 100) {
	await ready();
	const [rows] = await pool.query(`SELECT id, event, id_entity, status, attempts, next_at, response_code, response_body, error, date_add, date_edit FROM ${T.deliveries} WHERE id_webhook = ? ORDER BY id DESC LIMIT ?`, [id, limit]);
	return rows;
}

async function retry(idDelivery) {
	await pool.query(`UPDATE ${T.deliveries} SET status = 'pending', next_at = NOW(), date_edit = NOW() WHERE id = ? AND status = 'failed'`, [idDelivery]);
	kick();
}

/** Тестова подія "ping" на один вебхук */
async function test(id) {
	await ready();
	await enqueue([{ id: Number(id) }], "ping", null, { message: "Growth Contour webhook test" });
	kick();
}

/* ─── Події ─── */

let hooksCache = [];
let cacheAt = 0;
async function active() {
	if (Date.now() - cacheAt < 30000) return hooksCache;
	await ready();
	const [rows] = await pool.query(`SELECT id, events FROM ${T.hooks} WHERE status = 'active'`);
	hooksCache = rows.map((r) => ({ id: r.id, events: json(r.events, []) }));
	cacheAt = Date.now();
	return hooksCache;
}
const matches = (subs, ev) => subs.includes("*") || subs.includes(ev) || subs.includes(ev.split(".")[0] + ".*");

/** Чи підписаний хтось на події сутності (рушій автоматизацій не шукає подій, які нікому не потрібні) */
const listens = async (entity, events) => (await active()).some((h) => events.some((e) => matches(h.events, `${entity}.${e}`)));

async function enqueue(hooks, event, idEntity, data) {
	const now = new Date();
	for (const h of hooks) {
		const body = { id: crypto.randomUUID(), event, created_at: now.toISOString(), data };
		await pool.query(`INSERT INTO ${T.deliveries} (id_webhook, event, id_entity, payload, status, next_at, date_add, date_edit) VALUES (?, ?, ?, ?, 'pending', NOW(), NOW(), NOW())`, [h.id, event, idEntity, JSON.stringify(body)]);
	}
}

/**
 * Подія сутності (з engine.emit): є підписані вебхуки — запис читається один раз, у чергу — по доставці на кожен.
 * Ніколи не кидає помилку й не затримує код, що викликав подію.
 */
function fire(provider, event, id, extra) {
	setImmediate(async () => {
		try {
			const ev = provider.key + "." + event;
			const hooks = (await active()).filter((h) => matches(h.events, ev));
			if (!hooks.length) return;
			const o = await provider.load(id);
			if (!o) return;
			// Додаткові поля запису (controllers/fields) — у object.fields { код: значення }
			const cfEntity = { orders: "order", leads: "lead", deals: "deal" }[provider.key];
			const object = provider.payload(o);
			if (cfEntity) object.fields = await require("../fields/fields").codesOf(cfEntity, o.id).catch(() => ({}));
			await enqueue(hooks, ev, id, { id: o.id, ...(extra && extra.to !== undefined ? { to: extra.to } : {}), object });
			kick();
		} catch (e) {
			logging.error({ module: "webhooks", err: e }, "webhook enqueue failed");
		}
	});
}

/* ─── Доставка ─── */

async function deliver(row) {
	const [[h]] = await pool.query(`SELECT * FROM ${T.hooks} WHERE id = ?`, [row.id_webhook]);
	if (!h) return pool.query(`UPDATE ${T.deliveries} SET status = 'failed', error = 'webhook deleted', date_edit = NOW() WHERE id = ?`, [row.id]);
	// Денна квота доставок вебхука (0 = без обмежень): понад ліміт доставка не виконується, її можна повторити пізніше
	const q = await quotas.hit("webhook", h.id);
	if (!q.ok) return pool.query(`UPDATE ${T.deliveries} SET status = 'failed', error = 'daily quota exceeded', date_edit = NOW() WHERE id = ?`, [row.id]);
	const body = typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload);
	const ts = String(Math.floor(Date.now() / 1000));
	const secret = enc.decrypt(h.secret_c, h.secret_i, h.secret_t);
	const headers = { "Content-Type": "application/json", "User-Agent": "GrowthContour-Webhooks/1.0", "X-GC-Event": row.event, "X-GC-Delivery": String(row.id), "X-GC-Timestamp": ts };
	if (secret) headers["X-GC-Signature"] = "sha256=" + crypto.createHmac("sha256", secret).update(ts + "." + body).digest("hex");
	let ok = false;
	let code = null;
	let text = "";
	let error = await require("../leads/webhooks").checkUrl(h.url);
	if (!error) {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
		try {
			const r = await safeFetch(h.url, { method: "POST", headers, body, signal: ctrl.signal, redirect: "manual" });
			code = r.status;
			text = (await r.text().catch(() => "")).slice(0, 1000);
			ok = r.status >= 200 && r.status < 300;
			if (!ok) error = "http_" + r.status;
		} catch (e) {
			error = e.name === "AbortError" ? "timeout" : String((e.cause && e.cause.code) || e.message || e).slice(0, 200);
		} finally {
			clearTimeout(timer);
		}
	}
	const attempts = Number(row.attempts) + 1;
	if (ok) {
		await pool.query(`UPDATE ${T.deliveries} SET status = 'success', attempts = ?, response_code = ?, response_body = ?, error = NULL, date_edit = NOW() WHERE id = ?`, [attempts, code, text, row.id]);
		await pool.query(`UPDATE ${T.hooks} SET failures = 0, last_ok_at = NOW(), last_error = NULL WHERE id = ?`, [h.id]);
		return;
	}
	const final = attempts >= MAX_ATTEMPTS;
	await pool.query(`UPDATE ${T.deliveries} SET status = ?, attempts = ?, next_at = NOW() + INTERVAL ? MINUTE, response_code = ?, response_body = ?, error = ?, date_edit = NOW() WHERE id = ?`, [
		final ? "failed" : "pending",
		attempts,
		BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)],
		code,
		text,
		error,
		row.id,
	]);
	await pool.query(`UPDATE ${T.hooks} SET failures = failures + 1, last_error = ?, status = IF(failures + 1 >= ?, 'disabled', status) WHERE id = ?`, [String(error).slice(0, 255), DISABLE_AFTER, h.id]);
	if (Number(h.failures) + 1 >= DISABLE_AFTER) cacheAt = 0;
}

let busy = false;
async function drain() {
	if (busy) return;
	busy = true;
	try {
		await ready();
		for (let round = 0; round < 20; round++) {
			const conn = await pool.getConnection();
			let rows;
			try {
				await conn.beginTransaction();
				[rows] = await conn.query(`SELECT * FROM ${T.deliveries} WHERE status = 'pending' AND next_at <= NOW() ORDER BY next_at, id LIMIT 20 FOR UPDATE SKIP LOCKED`);
				if (rows.length) await conn.query(`UPDATE ${T.deliveries} SET status = 'running', date_edit = NOW() WHERE id IN (?)`, [rows.map((r) => r.id)]);
				await conn.commit();
			} catch (e) {
				await conn.rollback().catch(() => {});
				throw e;
			} finally {
				conn.release();
			}
			if (!rows.length) break;
			await Promise.all(rows.map((r) => deliver(r).catch((e) => logging.error(e))));
		}
	} catch (e) {
		logging.error(e);
	} finally {
		busy = false;
	}
}

let timer = null;
function kick() {
	if (timer) setImmediate(drain);
}
/** Ведучий процес: черга доставки; "зависли" після падіння (running > 10 хв) — знову в черзі */
function start() {
	if (timer) return;
	ready()
		.then(() => pool.query(`UPDATE ${T.deliveries} SET status = 'pending', next_at = NOW() WHERE status = 'running' AND date_edit < NOW() - INTERVAL 10 MINUTE`))
		.catch((e) => logging.error(e));
	timer = setInterval(drain, 15000);
	timer.unref();
}

module.exports = { events, list, save, remove, deliveries, retry, test, fire, listens, start, kick };