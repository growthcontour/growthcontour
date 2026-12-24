"use strict";

/**
 * Автоматизації: сутність "Замовлення". Події приходять з controllers/orders/notify.js (fire → engine.emit).
 * Поля для умов, дії над замовленням і змінні для текстів ({{reference}}, {{total}} …).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;

const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};

const events = [
	{ key: "new" },
	{ key: "status", filter: "statuses" },
	{ key: "paid" },
	{ key: "ttn" },
	{ key: "delivered" },
	{ key: "returned" },
	// Клієнт поставив 0–6 в опитуванні NPS (controllers/clients/nps.js)
	{ key: "nps_detractor" },
	{ key: "idle", filter: "statuses", params: [{ key: "days", type: "number", min: 1, max: 365, required: true }] },
	/*
	 * Повторний продаж: N днів після замовлення клієнт нічого не купив.
	 * skus порожньо — "давно не купував" (будь-яке замовлення); артикули через кому — "товар закінчується"
	 * (замовлення з цими товарами, і відтоді клієнт їх не купував). Один запуск на замовлення.
	 */
	{
		key: "repeat",
		params: [
			{ key: "repeat_days", type: "number", min: 1, max: 1825, required: true },
			{ key: "skus", type: "text", max: 1000 },
		],
	},
];

const fields = [
	{ key: "status", type: "enum", source: "statuses" },
	{ key: "integration", type: "enum", source: "integrations" },
	{ key: "manager", type: "enum", source: "users" },
	{ key: "total", type: "number" },
	{ key: "currency", type: "text" },
	{ key: "payment", type: "text" },
	{ key: "delivery", type: "text" },
	{ key: "source_channel", type: "text" },
	{ key: "is_paid", type: "bool" },
	{ key: "has_manager", type: "bool" },
	{ key: "first_order", type: "bool" },
	{ key: "risk", type: "rank", ranks: ["ok", "warn", "high"], options: ["ok", "warn", "high"] },
];

const actions = {
	orders_status: { kind: "act", params: [{ key: "status", type: "select", source: "statuses", required: true }] },
	orders_manager: { kind: "act", params: [{ key: "user", type: "select", source: "users" }] },
	orders_message: { kind: "act", params: [{ key: "template", type: "select", source: "templates", required: true }] },
	orders_note: { kind: "act", params: [{ key: "text", type: "textarea", required: true, max: 500 }] },
	// Видати документ (controllers/documents) і, за бажанням, надіслати його клієнту email-листом
	orders_document: {
		kind: "act",
		params: [
			{ key: "doc_type", type: "select", source: "doc_types", required: true },
			{ key: "send", type: "select", source: "doc_send" },
		],
	},
};

async function dicts(idLang) {
	const [[lang]] = await pool.query(`SELECT iso FROM \`${P}languages\` WHERE id = ?`, [idLang]).catch(() => [[]]);
	const iso = (lang && lang.iso) || process.env.APP_LOCALE || "uk";
	const i18n = require("../../config/i18n/i18n");
	const tr = (phrase) => i18n.__({ phrase, locale: iso });
	// Довільні форми — кожна окремо: "form:12"
	const documents = require("../documents/documents");
	const forms = await documents.ensureSchema().then(() => documents.templates.list()).catch(() => []);
	const doc_types = [
		...documents.issuable("order").filter((t) => t !== "form").map((t) => ({ id: t, name: tr("documents.types." + t) })),
		...forms.filter((t) => t.type === "form" && t.active && t.entity !== "deal").map((t) => ({ id: "form:" + t.id, name: t.name })),
	];
	const doc_send = [{ id: "email", name: tr("documents.ui.send_email") }];
	const [[statuses], [integrations], [templates]] = await Promise.all([
		pool.query(`SELECT s.id, sl.text AS name FROM \`${P}orders_status\` s LEFT JOIN \`${P}orders_status_lang\` sl ON sl.id_status = s.id AND sl.id_lang = ? ORDER BY s.id`, [idLang]),
		pool.query(`SELECT id, name FROM \`${P}settings_integrations\` ORDER BY name`),
		pool.query(`SELECT id, name FROM \`${P}orders_message_templates\` WHERE status = 1 ORDER BY sort_order, id`).catch(() => [[]]),
	]);
	return { statuses, integrations, templates, doc_types, doc_send };
}

async function load(id) {
	const [[o]] = await pool.query(`SELECT * FROM ${P}orders WHERE id = ? AND deleted_at IS NULL`, [id]);
	return o || null;
}

async function value(key, o) {
	const cf = json(o.custom_fields, {});
	switch (key) {
		case "status":
			return o.status;
		case "integration":
			return o.id_integration;
		case "manager":
			return o.id_user;
		case "total":
			return Number(o.total);
		case "currency":
			return o.currency_iso;
		case "payment":
			return cf._payment_method || "";
		case "delivery":
			return cf._delivery_method || "";
		case "source_channel":
			return o.source_channel || "";
		case "is_paid":
			return Number(o.is_paid) === 1;
		case "has_manager":
			return !!o.id_user;
		case "first_order": {
			if (!o.id_client) return true;
			const [[r]] = await pool.query(`SELECT COUNT(*) AS n FROM ${P}orders WHERE id_client = ? AND id <> ? AND deleted_at IS NULL`, [o.id_client, o.id]);
			return !Number(r.n);
		}
		case "risk": {
			const r = await require("../clients/risk").forOrder(o.id);
			return r ? r.level : "ok";
		}
	}
	return null;
}

const varKeys = ["id", "reference", "total", "currency", "client_name", "client_phone", "client_email", "url"];

function vars(o) {
	const c = json(o.client, {}) || {};
	const name = [c.firstname || c.first_name, c.lastname || c.last_name].filter(Boolean).join(" ");
	return { id: o.id, reference: o.reference, total: Number(o.total).toFixed(2), currency: o.currency_iso, client_name: name, client_phone: c.phone || "", client_email: c.email || "", url: (process.env.APP_URL || "").replace(/\/$/, "") + `/orders/${o.id}/` };
}

/** Дані для вебхука: без IP, user-agent і секретного ключа */
function payload(o) {
	const { ip, user_agent, secure_key, sync_hash, ...rest } = o;
	return { ...rest, client: json(o.client, null), custom_fields: json(o.custom_fields, null) };
}

const responsible = (o) => o.id_user || null;
const title = (o) => o.reference || "#" + o.id;
const url = (o) => `/orders/${o.id}/`;

/** Фільтр тригера: подія status — лише перехід у вибраний статус */
function matches(event, filter, extra, o) {
	if (event === "status" && filter) return Number(filter) === Number(extra.to || o.status);
	if (event === "idle" && filter) return Number(filter) === Number(o.status);
	return true;
}

/** Замовлення без змін N днів (у вибраному статусі або будь-якому), не скасовані; один запуск на версію (date_edit) */
async function idle(a) {
	const days = Math.max(1, parseInt((a.compiled.params || {}).days, 10) || 1);
	const status = a.compiled.filter ? Number(a.compiled.filter) : null;
	const [rows] = await pool.query(
		`SELECT o.id, CAST(o.date_edit AS CHAR) AS ref FROM \`${P}orders\` o
		  WHERE o.deleted_at IS NULL AND o.is_canceled = 0 AND o.date_edit < NOW() - INTERVAL ? DAY ${status ? "AND o.status = ?" : ""}
		    AND o.date_edit > NOW() - INTERVAL 365 DAY
		    AND NOT EXISTS (SELECT 1 FROM \`${P}automations_runs\` r WHERE r.id_automation = ? AND r.id_entity = o.id AND r.ref = CAST(o.date_edit AS CHAR))
		  LIMIT 200`,
		status ? [days, status, a.id] : [days, a.id]
	);
	return rows;
}

/** Повторний продаж (подія repeat): останнє замовлення клієнта N днів тому (з вибраними товарами — якщо задано) */
async function repeat(a) {
	const p = a.compiled.params || {};
	const days = Math.max(1, parseInt(p.repeat_days, 10) || 30);
	const skus = String(p.skus || "")
		.split(/[,;\n]/)
		.map((s) => s.trim())
		.filter(Boolean)
		.slice(0, 200);
	const has = (alias) => (skus.length ? `AND EXISTS (SELECT 1 FROM \`${P}orders_items\` i WHERE i.id_order = ${alias}.id AND i.sku IN (?))` : "");
	const params = [days, days];
	if (skus.length) params.push(skus);
	if (skus.length) params.push(skus);
	params.push(a.id);
	const [rows] = await pool.query(
		`SELECT o.id, CAST(o.id AS CHAR) AS ref FROM \`${P}orders\` o
		  WHERE o.deleted_at IS NULL AND o.is_canceled = 0 AND o.id_client IS NOT NULL
		    AND o.date_add < NOW() - INTERVAL ? DAY AND o.date_add > NOW() - INTERVAL (? + 14) DAY
		    ${has("o")}
		    AND NOT EXISTS (SELECT 1 FROM \`${P}orders\` n WHERE n.id_client = o.id_client AND n.id > o.id AND n.deleted_at IS NULL AND n.is_canceled = 0 ${has("n")})
		    AND NOT EXISTS (SELECT 1 FROM \`${P}automations_runs\` r WHERE r.id_automation = ? AND r.id_entity = o.id AND r.ref = CAST(o.id AS CHAR))
		  LIMIT 200`,
		params
	);
	return rows;
}

/** Дія над замовленням: "ok" | "skip" (кидає помилку — "error" у журналі) */
async function act(type, d, o, ctx) {
	const notify = require("../orders/notify");
	switch (type) {
		case "orders_status": {
			const to = parseInt(d.status, 10);
			if (!to || Number(o.status) === to) return "skip";
			const { applyStatus } = require("../orders/statusFlags");
			const conn = await pool.getConnection();
			let r;
			try {
				await conn.beginTransaction();
				r = await applyStatus(conn, o.id, to, { source: "system", comment: "automation #" + ctx.id, extra: { automation: ctx.id } });
				await conn.commit();
			} catch (e) {
				await conn.rollback().catch(() => {});
				throw e;
			} finally {
				conn.release();
			}
			if (!r) return "skip";
			o.status = to;
			require("../orders/outboxProcessor").kickOutbox();
			notify.fire(o.id, "status", { to, depth: ctx.depth + 1 });
			if (r.flags.is_paid && !r.was_paid) notify.fire(o.id, "paid", { depth: ctx.depth + 1 });
			return "ok";
		}
		case "orders_manager": {
			const to = parseInt(d.user, 10) || null;
			if ((o.id_user || null) === to) return "skip";
			await pool.query(`UPDATE ${P}orders SET id_user = ?, date_edit = NOW() WHERE id = ?`, [to, o.id]);
			await pool.query(`INSERT INTO ${P}orders_events (id_order, id_user, type, payload, source, date_add) VALUES (?, NULL, 'assigned', ?, 'system', NOW())`, [o.id, JSON.stringify({ from: o.id_user || null, to, automation: ctx.id })]);
			o.id_user = to;
			return "ok";
		}
		case "orders_message": {
			const [[t]] = await pool.query(`SELECT id, text, id_service FROM ${P}orders_message_templates WHERE id = ? AND status = 1`, [parseInt(d.template, 10) || 0]);
			if (!t) return "skip";
			const id = await require("../orders/messages").enqueue({ idOrder: o.id, text: t.text, idTemplate: t.id, idService: t.id_service, source: "auto" });
			return id ? "ok" : "skip";
		}
		case "orders_note": {
			const text = String(ctx.render(d.text) || "").trim().slice(0, 500);
			if (!text) return "skip";
			await pool.query(`UPDATE ${P}orders SET note = CONCAT_WS('\\n', NULLIF(note, ''), ?), date_edit = NOW() WHERE id = ?`, [text, o.id]);
			return "ok";
		}
		case "orders_document": {
			const documents = require("../documents/documents");
			const [type, form] = String(d.doc_type || "").split(":");
			if (!documents.issuable("order").includes(type) || (type === "form" && !Number(form))) return "skip";
			const r = await documents.issue(o.id, type, null, null, Number(form) || 0);
			if (d.send === "email") await require("../documents/send").sendEmail(o.id, r.id, {}, null, "system");
			return "ok";
		}
	}
	return "skip";
}

module.exports = { key: "orders", events, fields, actions, varKeys, dicts, load, value, vars, payload, responsible, title, url, matches, idle, polled: { repeat }, act };