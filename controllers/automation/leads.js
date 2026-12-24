"use strict";

/**
 * Автоматизації: сутність "Ліди". Події: controllers/leads/automations.js (emit — з тих самих місць, що й раніше),
 * "без змін N днів" — idle() з фонової служби лідів (scanIdle, раз на 10 хв).
 * Дії — ті самі, що були в автоматизаціях лідів: з історією ліда, вебхуками, SLA і наступними подіями.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const i18n = require("../../config/i18n/i18n");

const P = config.get("configDatabase").prefix;
const LOCALE = process.env.APP_LOCALE || "uk";
const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});

const parse = (v, d) => {
	if (v === null || v === undefined) return d;
	if (typeof v !== "string") return v;
	try {
		return JSON.parse(v);
	} catch {
		return d;
	}
};

const events = [{ key: "created" }, { key: "stage_enter", filter: "stages" }, { key: "status_change", filter: "statuses" }, { key: "idle", filter: "stages", params: [{ key: "days", type: "number", min: 1, max: 365, required: true }] }];

const fields = [
	{ key: "stage", type: "enum", source: "stages" },
	{ key: "status", type: "enum", source: "statuses" },
	{ key: "pipeline", type: "enum", source: "pipelines" },
	{ key: "source", type: "enum", source: "sources" },
	{ key: "capture", type: "enum", options: ["api", "webchat", "contact-center", "manual"] },
	{ key: "manager", type: "enum", source: "users" },
	{ key: "has_manager", type: "bool" },
	{ key: "priority", type: "enum", source: "priorities" },
	{ key: "temperature", type: "enum", source: "temperatures" },
	{ key: "qualification", type: "enum", source: "qualifications" },
	{ key: "value", type: "number" },
	{ key: "phone", type: "text" },
	{ key: "email", type: "text" },
	{ key: "score", type: "number" },
	// Перший контакт: чи вже відповіли (перша відповідь менеджера), чи є email
	{ key: "has_response", type: "bool" },
	{ key: "has_email", type: "bool" },
];

const sel = (key, source, required = true) => ({ key, type: "select", source, required });
const actions = {
	leads_task: {
		kind: "act",
		params: [
			{ key: "title", type: "text", required: true, max: 500 },
			{ key: "text", type: "textarea", max: 5000 },
			{ key: "due_hours", type: "number", min: 0, max: 8760 },
		],
	},
	leads_manager: {
		kind: "act",
		params: [{ key: "assign", type: "select", options: ["user", "rules"], required: true }, sel("user", "users", false), { key: "only_empty", type: "select", options: ["", "1"] }],
	},
	leads_stage: { kind: "act", params: [sel("stage", "stages")] },
	leads_status: { kind: "act", params: [sel("status", "statuses")] },
	leads_priority: { kind: "act", params: [sel("priority", "priorities")] },
	leads_temperature: { kind: "act", params: [sel("temperature", "temperatures")] },
	leads_qualification: { kind: "act", params: [sel("qualification", "qualifications")] },
	leads_source: { kind: "act", params: [sel("source", "sources")] },
	leads_tag_add: { kind: "act", params: [sel("tag", "tags")] },
	leads_tag_remove: { kind: "act", params: [sel("tag", "tags")] },
	leads_comment: { kind: "act", params: [{ key: "text", type: "textarea", required: true, max: 5000 }] },
	// Лист клієнту ліда (перший контакт тощо): на email з контактів ліда, від імені компанії (пошта системи)
	leads_email: {
		kind: "act",
		params: [
			{ key: "subject", type: "text", required: true, max: 255 },
			{ key: "text", type: "textarea", required: true, max: 10000 },
		],
	},
};

async function dicts(idLang) {
	const d = await require("../leads/create").formDicts(idLang);
	return { stages: d.stages, statuses: d.statuses, pipelines: d.pipelines, sources: d.sources, priorities: d.priorities, temperatures: d.temperatures, qualifications: d.qualifications, tags: d.tags };
}

async function load(id) {
	const [[l]] = await pool.query(
		`SELECT l.id, l.title, l.id_manager, l.id_source, l.id_pipeline, l.id_stage, l.id_status, l.id_priority, l.id_temperature, l.id_qualification, l.capture_type, l.value, l.score,
		        l.contact_info, l.date_edit, l.first_response_at, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS manager_name
		   FROM \`${P}leads\` l LEFT JOIN \`${P}users\` u ON u.id = l.id_manager WHERE l.id = ? AND l.deleted_at IS NULL`,
		[id]
	);
	if (!l) return null;
	l.contact = parse(l.contact_info, {}) || {};
	return l;
}

async function value(key, l) {
	switch (key) {
		case "stage":
			return l.id_stage;
		case "status":
			return l.id_status;
		case "pipeline":
			return l.id_pipeline;
		case "source":
			return l.id_source;
		case "capture":
			return l.capture_type || "";
		case "manager":
			return l.id_manager;
		case "has_manager":
			return !!l.id_manager;
		case "priority":
			return l.id_priority;
		case "temperature":
			return l.id_temperature;
		case "qualification":
			return l.id_qualification;
		case "value":
			return Number(l.value) || 0;
		case "phone":
			// Лише цифри з "+" — щоб "починається з" працювало для будь-якого запису номера
			return String(l.contact.phone || "").replace(/[^\d+]/g, "");
		case "email":
			return l.contact.email || "";
		case "score":
			return Number(l.score) || 0;
		case "has_response":
			return !!l.first_response_at;
		case "has_email":
			return require("../../helpers/security").isEmail(String(l.contact.email || "").trim());
	}
	return null;
}

const varKeys = ["id", "title", "name", "phone", "email", "value", "url", "manager"];
function vars(l) {
	return { id: l.id, title: l.title || "#" + l.id, name: l.contact.name || "", phone: l.contact.phone || "", email: l.contact.email || "", value: l.value, url: (process.env.APP_URL || "").replace(/\/$/, "") + `/leads/${l.id}/`, manager: l.manager_name || "" };
}
function payload(l) {
	const { contact_info, ...rest } = l;
	return rest;
}
const responsible = (l) => l.id_manager || null;
const title = (l) => l.title || "#" + l.id;
const url = (l) => `/leads/${l.id}/`;

/** Фільтр тригера: етап (stage_enter, idle) або статус (status_change) */
function matches(event, filter, extra, l) {
	if (!filter) return true;
	if (event === "stage_enter" || event === "idle") return Number(filter) === Number(l.id_stage);
	if (event === "status_change") return Number(filter) === Number(l.id_status);
	return true;
}

/**
 * Ліди без змін N днів для автоматизації a (compiled.params.days, compiled.filter — етап):
 * не закриті (виграні / програні), один запуск на "версію" ліда (ref = date_edit).
 */
async function idle(a) {
	const days = Math.max(1, parseInt((a.compiled.params || {}).days, 10) || 1);
	const stage = a.compiled.filter ? Number(a.compiled.filter) : null;
	const [rows] = await pool.query(
		`SELECT l.id, CAST(l.date_edit AS CHAR) AS ref FROM \`${P}leads\` l
		  WHERE l.deleted_at IS NULL AND l.is_converted = 0 AND l.date_edit < NOW() - INTERVAL ? DAY ${stage ? "AND l.id_stage = ?" : ""}
		    AND NOT EXISTS (SELECT 1 FROM \`${P}leads_settings_status\` st WHERE st.id = l.id_status AND st.system_type IN ('won', 'lost'))
		    AND NOT EXISTS (SELECT 1 FROM \`${P}automations_runs\` r WHERE r.id_automation = ? AND r.id_entity = l.id AND r.ref = CAST(l.date_edit AS CHAR))
		  LIMIT 200`,
		stage ? [days, stage, a.id] : [days, a.id]
	);
	return rows;
}

async function history(idLead, field, oldV, newV, comment) {
	await pool.query(
		`INSERT INTO \`${P}leads_history\` (id_lead, id_manager, action_type, field_name, value_old, value_new, comment, source, ip, date_add) VALUES (?, NULL, 'field_change', ?, ?, ?, ?, 'system', NULL, NOW())`,
		[idLead, field, oldV == null ? "" : String(oldV), newV == null ? "" : String(newV), comment || null]
	);
}

const FIELD = { leads_priority: ["id_priority", "priority"], leads_temperature: ["id_temperature", "temperature"], leads_qualification: ["id_qualification", "qualification"], leads_source: ["id_source", "source"] };

/** Дія над лідом: "ok" | "skip"; після зміни етапу / статусу — подія далі (ланцюжок, глибина + 1) */
async function act(type, d, l, ctx) {
	const hooks = require("../leads/webhooks");
	const engine = require("./engine");
	switch (type) {
		case "leads_task": {
			const [r] = await pool.query(
				`INSERT INTO \`${P}leads_activities\` (id_lead, id_manager, type, direction, status, subject, body, duration_sec, scheduled_at, date_add, date_edit)
				 VALUES (?, ?, 'task', 'outbound', 'planned', ?, ?, 0, NOW() + INTERVAL ? HOUR, NOW(), NOW())`,
				[l.id, l.id_manager || null, ctx.render(d.title), ctx.render(d.text) || null, Number(d.due_hours) || 0]
			);
			await require("../leads/reminders").schedule(r.insertId).catch((e) => logging.error(e));
			return "ok";
		}
		case "leads_manager": {
			if (d.assign === "rules") {
				if (l.id_manager) return "skip";
				const r = await require("../leads/routing").assign(l.id);
				if (r && r.id_manager) l.id_manager = r.id_manager;
				return r && r.id_manager ? "ok" : "skip";
			}
			const to = parseInt(d.user, 10);
			if (!to || (d.only_empty && l.id_manager) || Number(l.id_manager) === to) return "skip";
			const [[u]] = await pool.query(`SELECT id FROM \`${P}users\` WHERE id = ? AND active = 1`, [to]);
			if (!u) throw new Error("user");
			await pool.query(`UPDATE \`${P}leads\` SET id_manager = ?, date_edit = NOW() WHERE id = ?`, [to, l.id]);
			await history(l.id, "id_manager", l.id_manager, to, ctx.name);
			hooks.fire("lead.assigned", l.id, { previous: { id_manager: l.id_manager } });
			Promise.resolve(
				require("../notifications").notify({
					type: "leads.assigned",
					channels: ["inapp"],
					audience: { user: to },
					key: `leads_assigned_${l.id}_${to}`,
					priority: 6,
					payload: { title: tSys("leads.view.n.assigned", { id: String(l.id) }), name: title(l), message: ctx.name, url: url(l) },
				})
			).catch((e) => logging.error(e));
			l.id_manager = to;
			return "ok";
		}
		case "leads_stage": {
			if (Number(l.id_stage) === Number(d.stage)) return "skip";
			const [[st]] = await pool.query(`SELECT id, id_pipeline FROM \`${P}leads_pipeline_stages\` WHERE id = ? AND is_active = 1`, [d.stage]);
			if (!st) throw new Error("stage");
			await pool.query(`UPDATE \`${P}leads\` SET id_stage = ?, id_pipeline = ?, date_edit = NOW() WHERE id = ?`, [st.id, st.id_pipeline, l.id]);
			await history(l.id, "id_stage", l.id_stage, st.id, ctx.name);
			hooks.fire("lead.stage_changed", l.id, { previous: { id_stage: l.id_stage } });
			l.id_stage = st.id;
			l.id_pipeline = st.id_pipeline;
			await require("../leads/sla").arm(l.id).catch((e) => logging.error(e));
			await engine.emit("leads", "stage_enter", l.id, { depth: ctx.depth + 1 });
			return "ok";
		}
		case "leads_status": {
			if (Number(l.id_status) === Number(d.status)) return "skip";
			const [[st]] = await pool.query(`SELECT id FROM \`${P}leads_settings_status\` WHERE id = ? AND is_active = 1`, [d.status]);
			if (!st) throw new Error("status");
			await pool.query(`UPDATE \`${P}leads\` SET id_status = ?, date_edit = NOW() WHERE id = ?`, [st.id, l.id]);
			await history(l.id, "id_status", l.id_status, st.id, ctx.name);
			hooks.fire("lead.status_changed", l.id, { previous: { id_status: l.id_status } });
			l.id_status = st.id;
			await engine.emit("leads", "status_change", l.id, { depth: ctx.depth + 1 });
			return "ok";
		}
		case "leads_priority":
		case "leads_temperature":
		case "leads_qualification":
		case "leads_source": {
			const [col, key] = FIELD[type];
			const v = parseInt(d[key], 10);
			if (!v || Number(l[col]) === v) return "skip";
			await pool.query(`UPDATE \`${P}leads\` SET ${col} = ?, date_edit = NOW() WHERE id = ?`, [v, l.id]);
			await history(l.id, col, l[col], v, ctx.name);
			hooks.fire("lead.updated", l.id, { changes: [col] });
			l[col] = v;
			return "ok";
		}
		case "leads_tag_add":
		case "leads_tag_remove": {
			const tag = parseInt(d.tag, 10);
			const [rel] = await pool.query(`SELECT id_tag FROM \`${P}leads_tags_rel\` WHERE id_lead = ? ORDER BY id_tag`, [l.id]);
			const old = rel.map((r) => Number(r.id_tag));
			const adding = type === "leads_tag_add";
			if (adding === old.includes(tag)) return "skip";
			if (adding) await pool.query(`INSERT IGNORE INTO \`${P}leads_tags_rel\` (id_lead, id_tag) SELECT ?, id FROM \`${P}leads_tags\` WHERE id = ?`, [l.id, tag]);
			else await pool.query(`DELETE FROM \`${P}leads_tags_rel\` WHERE id_lead = ? AND id_tag = ?`, [l.id, tag]);
			const next = adding ? [...old, tag].sort((x, y) => x - y) : old.filter((x) => x !== tag);
			await pool.query(`UPDATE \`${P}leads\` SET date_edit = NOW() WHERE id = ?`, [l.id]);
			await history(l.id, "tags", old.join(","), next.join(","), ctx.name);
			hooks.fire("lead.updated", l.id, { changes: ["tags"] });
			return "ok";
		}
		case "leads_comment": {
			const text = ctx.render(d.text).trim();
			if (!text) return "skip";
			await pool.query(
				`INSERT INTO \`${P}leads_history\` (id_lead, id_manager, action_type, field_name, value_old, value_new, comment, source, ip, date_add) VALUES (?, NULL, 'comment', NULL, NULL, NULL, ?, 'system', NULL, NOW())`,
				[l.id, text]
			);
			return "ok";
		}
		case "leads_email": {
			const to = String(l.contact.email || "").trim();
			if (!require("../../helpers/security").isEmail(to)) return "skip";
			const subject = ctx.render(d.subject).trim();
			const text = ctx.render(d.text).trim();
			if (!subject || !text) return "skip";
			await require("../mail/mail").sendClientEmail(to, subject, text);
			await pool.query(
				`INSERT INTO \`${P}leads_history\` (id_lead, id_manager, action_type, field_name, value_old, value_new, comment, source, ip, date_add) VALUES (?, NULL, 'email_sent', 'email', NULL, ?, ?, 'system', NULL, NOW())`,
				[l.id, to, subject]
			);
			return "ok";
		}
	}
	return "skip";
}

/** Після запуску з діями — запис в історії ліда (як раніше: "спрацювала автоматизація") */
async function after(l, ctx) {
	await pool.query(
		`INSERT INTO \`${P}leads_history\` (id_lead, id_manager, action_type, field_name, value_old, value_new, comment, source, ip, date_add) VALUES (?, NULL, 'automation_fired', ?, NULL, NULL, ?, 'system', NULL, NOW())`,
		[l.id, "automation:" + ctx.id, ctx.name]
	);
}

module.exports = { key: "leads", events, fields, actions, varKeys, dicts, load, value, vars, payload, responsible, title, url, matches, idle, act, after };