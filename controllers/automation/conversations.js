"use strict";

/**
 * Автоматизації: сутність "Діалоги" (контакт-центр). Події — з controllers/contact-center/model.js після commit:
 * created (новий або відкритий заново діалог), message_in (вхідне повідомлення), assigned, status;
 * idle — "без відповіді N хвилин" (останнє повідомлення від клієнта, діалог відкритий) — з фонового обробника рушія.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const STATUSES = ["open", "pending", "resolved", "archived"];

const events = [
	{ key: "created" },
	{ key: "message_in" },
	{ key: "assigned" },
	{ key: "status", filter: "cc_statuses", options: STATUSES },
	{ key: "idle", params: [{ key: "minutes", type: "number", min: 1, max: 100000, required: true }] },
	{ key: "rated" },
];

const fields = [
	{ key: "channel", type: "enum", source: "channels" },
	{ key: "channel_type", type: "enum", source: "channel_types" },
	{ key: "status", type: "enum", options: STATUSES },
	{ key: "manager", type: "enum", source: "users" },
	{ key: "has_manager", type: "bool" },
	{ key: "answered", type: "bool" },
	{ key: "messages_count", type: "number" },
	{ key: "priority", type: "number" },
	{ key: "last_text", type: "text" },
	{ key: "contact_name", type: "text" },
	{ key: "contact_phone", type: "text" },
	{ key: "contact_email", type: "text" },
	{ key: "has_client", type: "bool" },
	{ key: "rating", type: "number" },
	{ key: "sla_breached", type: "bool" },
];

const actions = {
	cc_assign: { kind: "act", params: [{ key: "user", type: "select", source: "users", required: true }] },
	cc_status: { kind: "act", params: [{ key: "status", type: "select", options: STATUSES, required: true }] },
	cc_reply: { kind: "act", params: [{ key: "text", type: "textarea", required: true, max: 4000 }] },
	cc_priority: { kind: "act", params: [{ key: "priority", type: "number", min: 0, max: 10, required: true }] },
};

async function dicts() {
	const [channels] = await pool.query(`SELECT id, name FROM \`${P}contact_center_channels\` WHERE deleted = 0 ORDER BY sort_order, id`);
	const types = require("../contact-center/channels/index").meta();
	return { channels, channel_types: types.map((t) => ({ id: t.code, name: t.label || t.code })) };
}

async function load(id) {
	const [[c]] = await pool.query(
		`SELECT c.*, ch.type AS channel_type, ch.name AS channel_name, ch.status AS channel_active,
		        ct.name AS contact_name, ct.username AS contact_username, ct.phone AS contact_phone, ct.email AS contact_email, ct.external_id, ct.id_client
		   FROM \`${P}contact_center_conversations\` c
		   JOIN \`${P}contact_center_channels\` ch ON ch.id = c.id_channel
		   JOIN \`${P}contact_center_contacts\` ct ON ct.id = c.id_contact
		  WHERE c.id = ?`,
		[id]
	);
	return c || null;
}

async function value(key, c) {
	switch (key) {
		case "channel":
			return c.id_channel;
		case "channel_type":
			return c.channel_type;
		case "status":
			return c.status;
		case "manager":
			return c.id_manager;
		case "has_manager":
			return !!c.id_manager;
		case "answered":
			return !!c.date_first_reply;
		case "messages_count":
			return Number(c.messages_count) || 0;
		case "priority":
			return Number(c.priority) || 0;
		case "last_text":
			return c.last_message_text || "";
		case "contact_name":
			return c.contact_name || c.contact_username || "";
		case "contact_phone":
			return String(c.contact_phone || "").replace(/[^\d+]/g, "");
		case "contact_email":
			return c.contact_email || "";
		case "has_client":
			return !!c.id_client;
		case "rating": {
			const [[r]] = await pool.query(`SELECT score FROM \`${P}contact_center_ratings\` WHERE id_conversation = ?`, [c.id]).catch(() => [[null]]);
			return r && r.score !== null ? Number(r.score) : null;
		}
		case "sla_breached": {
			const [[r]] = await pool.query(`SELECT MAX(breached) AS b FROM \`${P}contact_center_sla\` WHERE id_conversation = ?`, [c.id]).catch(() => [[null]]);
			return !!(r && Number(r.b));
		}
	}
	return null;
}

const varKeys = ["id", "contact_name", "channel", "last_text", "url"];
function vars(c) {
	return { id: c.id, contact_name: c.contact_name || (c.contact_username ? "@" + c.contact_username : ""), channel: c.channel_name, last_text: c.last_message_text || "", url: (process.env.APP_URL || "").replace(/\/$/, "") + url(c) };
}
function payload(c) {
	const { url_token, external_id, ...rest } = c;
	return rest;
}
const responsible = (c) => c.id_manager || null;
const title = (c) => c.contact_name || (c.contact_username ? "@" + c.contact_username : "#" + c.id);
const url = (c) => (c.url_token ? `/contact-center/chat/${c.url_token}/` : "/contact-center/");

function matches(event, filter, extra, c) {
	if (event === "status" && filter) return String(filter) === String(extra.to || c.status);
	return true;
}

/** Відкриті діалоги, де клієнт написав останнім і чекає довше N хвилин; один запуск на останнє повідомлення */
async function idle(a) {
	const minutes = Math.max(1, parseInt((a.compiled.params || {}).minutes, 10) || 1);
	const [rows] = await pool.query(
		`SELECT c.id, CAST(c.date_last_message AS CHAR) AS ref FROM \`${P}contact_center_conversations\` c
		  WHERE c.status IN ('open', 'pending') AND c.last_message_dir = 'in' AND c.date_last_message < NOW() - INTERVAL ? MINUTE
		    AND c.date_last_message > NOW() - INTERVAL 30 DAY
		    AND NOT EXISTS (SELECT 1 FROM \`${P}automations_runs\` r WHERE r.id_automation = ? AND r.id_entity = c.id AND r.ref = CAST(c.date_last_message AS CHAR))
		  LIMIT 200`,
		[minutes, a.id]
	);
	return rows;
}

async function act(type, d, c, ctx) {
	const model = require("../contact-center/model");
	const realtime = require("../contact-center/realtime");
	switch (type) {
		case "cc_assign": {
			const to = parseInt(d.user, 10);
			if (!to || Number(c.id_manager) === to) return "skip";
			const owner = c.id_manager ? Number(c.id_manager) : null;
			await model.assignManager(c.id, to, { depth: ctx.depth + 1 });
			if (owner !== null) realtime.conversationRemoved(c.id, owner);
			realtime.conversationStatus(c.id, "assigned");
			c.id_manager = to;
			return "ok";
		}
		case "cc_status": {
			if (!STATUSES.includes(d.status) || c.status === d.status) return "skip";
			await model.setStatus(c.id, d.status, { depth: ctx.depth + 1 });
			c.status = d.status;
			return "ok";
		}
		case "cc_priority": {
			const v = Math.max(0, Math.min(10, parseInt(d.priority, 10) || 0));
			if (Number(c.priority) === v) return "skip";
			await pool.query(`UPDATE \`${P}contact_center_conversations\` SET priority = ? WHERE id = ?`, [v, c.id]);
			c.priority = v;
			return "ok";
		}
		case "cc_reply": {
			// Від імені відповідального, як службове повідомлення (не закриває очікування для SLA)
			const text = String(ctx.render(d.text) || "").trim();
			if (!text || Number(c.channel_active) !== 1) return "skip";
			if (!(await require("../contact-center/desk").sendText(c.id, text))) throw new Error("send failed");
			return "ok";
		}
	}
	logging.warn({ module: "automation", type }, "unknown conversation action");
	return "skip";
}

module.exports = { key: "conversations", events, fields, actions, varKeys, dicts, load, value, vars, payload, responsible, title, url, matches, idle, act };