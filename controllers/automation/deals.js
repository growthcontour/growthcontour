"use strict";

/**
 * Автоматизації: сутність "Угоди". Події:
 *   created — нова угода (вручну або з ліда);
 *   stage_change — угода перейшла на стадію (фільтр — стадія), won / lost — виграна / програна (controllers/deals/items.js changeStage);
 *   idle — угода без змін N днів (фільтр — стадія; лише відкриті), фонова перевірка рушія;
 *   document_viewed / document_signed / document_declined — клієнт відкрив, підписав чи відхилив документ за посиланням (фільтр — тип).
 * Дії: задача угоди (спільна таблиця задач), відповідальний (конкретний або по черзі серед учасників групи),
 *   стадія, ймовірність, нотатка в історії угоди, проєкт з угоди (за шаблоном або порожній).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;

const events = [
	{ key: "created" },
	{ key: "stage_change", filter: "stages" },
	{ key: "won" },
	{ key: "lost" },
	{ key: "idle", filter: "stages", params: [{ key: "days", type: "number", min: 1, max: 365, required: true }] },
	// Документ угоди за посиланням на підпис (controllers/documents/sign.js): відкрито, підписано, відхилено (фільтр — тип)
	{ key: "document_viewed", filter: "doc_types" },
	{ key: "document_signed", filter: "doc_types" },
	{ key: "document_declined", filter: "doc_types" },
];

const fields = [
	{ key: "stage", type: "enum", source: "stages" },
	{ key: "pipeline", type: "enum", source: "pipelines" },
	{ key: "deal_type", type: "enum", source: "types" },
	{ key: "source", type: "enum", source: "sources" },
	{ key: "manager", type: "enum", source: "users" },
	{ key: "has_manager", type: "bool" },
	{ key: "has_client", type: "bool" },
	{ key: "amount", type: "number" },
	{ key: "probability", type: "number" },
	{ key: "currency", type: "text" },
	{ key: "title", type: "text" },
	{ key: "days_in_stage", type: "number" },
];

const sel = (key, source, required = true) => ({ key, type: "select", source, required });
const actions = {
	deals_task: {
		kind: "act",
		params: [
			{ key: "title", type: "text", required: true, max: 255 },
			{ key: "text", type: "textarea", max: 5000 },
			{ key: "due_hours", type: "number", min: 0, max: 8760 },
		],
	},
	deals_manager: { kind: "act", params: [{ key: "assign", type: "select", options: ["user", "round", "least_loaded"], required: true }, sel("user", "users", false), sel("group", "groups", false), { key: "only_empty", type: "select", options: ["", "1"] }, { key: "by_schedule", type: "select", options: ["", "1"] }, { key: "by_language", type: "select", options: ["", "1"] }] },
	deals_stage: { kind: "act", params: [sel("stage", "stages")] },
	deals_probability: { kind: "act", params: [{ key: "probability", type: "number", min: 0, max: 100, required: true }] },
	deals_note: { kind: "act", params: [{ key: "text", type: "textarea", required: true, max: 5000 }] },
	deals_project: { kind: "act", params: [sel("template", "project_templates", false)] },
};

async function dicts(idLang) {
	const [[stages], [pipelines], [types], [sources], [tpl]] = await Promise.all([
		pool.query(
			`SELECT s.id, CONCAT(COALESCE(pl.name, ''), ' · ', COALESCE(sl.name, CONCAT('#', s.id))) AS name
			   FROM \`${P}deals_stage\` s LEFT JOIN \`${P}deals_stage_lang\` sl ON sl.id_stage = s.id AND sl.id_lang = ?
			   LEFT JOIN \`${P}deals_pipeline_lang\` pl ON pl.id_pipeline = s.id_pipeline AND pl.id_lang = ?
			  WHERE s.active = 1 ORDER BY s.id_pipeline, s.sort_order`,
			[idLang, idLang]
		),
		pool.query(`SELECT p.id, COALESCE(pl.name, CONCAT('#', p.id)) AS name FROM \`${P}deals_pipeline\` p LEFT JOIN \`${P}deals_pipeline_lang\` pl ON pl.id_pipeline = p.id AND pl.id_lang = ? ORDER BY p.id`, [idLang]).catch(() => [[]]),
		pool.query(`SELECT t.id, COALESCE(tl.name, CONCAT('#', t.id)) AS name FROM \`${P}deals_type\` t LEFT JOIN \`${P}deals_type_lang\` tl ON tl.id_deal_type = t.id AND tl.id_lang = ? ORDER BY t.id`, [idLang]).catch(() => [[]]),
		pool.query(`SELECT s.id, COALESCE(sl.name, CONCAT('#', s.id)) AS name FROM \`${P}deals_source\` s LEFT JOIN \`${P}deals_source_lang\` sl ON sl.id_source = s.id AND sl.id_lang = ? ORDER BY s.id`, [idLang]).catch(() => [[]]),
		pool.query(`SELECT id, name FROM \`${P}projects_templates\` ORDER BY name`).catch(() => [[]]),
	]);
	// Типи документів угоди — назви мовою користувача
	const [[lang]] = await pool.query(`SELECT iso FROM \`${P}languages\` WHERE id = ?`, [idLang]).catch(() => [[null]]);
	const i18n = require("../../config/i18n/i18n");
	const locale = (lang && lang.iso) || process.env.APP_LOCALE || "uk";
	const doc_types = require("../documents/documents").issuable("deal").map((t) => ({ id: t, name: i18n.__({ phrase: "documents.types." + t, locale }) }));
	// Групи користувачів (groups) і користувачі (users) рушій додає сам
	return { stages, pipelines, types, sources, project_templates: tpl, doc_types };
}

async function load(id) {
	const [[d]] = await pool.query(
		`SELECT d.id, d.title, d.deal_number, d.id_pipeline, d.id_stage, d.id_deal_type, d.id_source, d.id_user, d.id_client, d.amount_final, d.amount_currency, d.probability,
		        d.date_stage_changed, d.date_add, d.date_edit, s.stage_type
		   FROM \`${P}deals\` d LEFT JOIN \`${P}deals_stage\` s ON s.id = d.id_stage WHERE d.id = ? AND d.active = 1`,
		[id]
	);
	return d || null;
}

async function value(key, d) {
	switch (key) {
		case "stage":
			return d.id_stage;
		case "pipeline":
			return d.id_pipeline;
		case "deal_type":
			return d.id_deal_type;
		case "source":
			return d.id_source;
		case "manager":
			return d.id_user;
		case "has_manager":
			return !!d.id_user;
		case "has_client":
			return !!d.id_client;
		case "amount":
			return Number(d.amount_final) || 0;
		case "probability":
			return Number(d.probability) || 0;
		case "currency":
			return d.amount_currency || "";
		case "title":
			return d.title || "";
		case "days_in_stage":
			return Math.floor((Date.now() - new Date(d.date_stage_changed || d.date_add).getTime()) / 86400000);
	}
	return null;
}

const varKeys = ["id", "number", "title", "amount", "currency", "url"];
function vars(d) {
	return { id: d.id, number: d.deal_number || "", title: d.title || "#" + d.id, amount: d.amount_final, currency: d.amount_currency || "", url: (process.env.APP_URL || "").replace(/\/$/, "") + `/deals/${d.id}` };
}
const payload = (d) => ({ ...d });
const responsible = (d) => d.id_user || null;
const title = (d) => d.title || "#" + d.id;
const url = (d) => `/deals/${d.id}`;

function matches(event, filter, extra, d) {
	if (!filter) return true;
	if (event === "stage_change" || event === "idle") return Number(filter) === Number(d.id_stage);
	if (event.startsWith("document_")) return String(filter) === String((extra && extra.doc_type) || "");
	return true;
}

/** Відкриті угоди без змін N днів: один запуск на "версію" угоди (ref = date_edit) */
async function idle(a) {
	const days = Math.max(1, parseInt((a.compiled.params || {}).days, 10) || 1);
	const stage = a.compiled.filter ? Number(a.compiled.filter) : null;
	const [rows] = await pool.query(
		`SELECT d.id, CAST(d.date_edit AS CHAR) AS ref FROM \`${P}deals\` d JOIN \`${P}deals_stage\` s ON s.id = d.id_stage
		  WHERE d.active = 1 AND s.stage_type = 'open' AND d.date_edit < NOW() - INTERVAL ? DAY ${stage ? "AND d.id_stage = ?" : ""}
		    AND NOT EXISTS (SELECT 1 FROM \`${P}automations_runs\` r WHERE r.id_automation = ? AND r.id_entity = d.id AND r.ref = CAST(d.date_edit AS CHAR))
		  LIMIT 200`,
		stage ? [days, stage, a.id] : [days, a.id]
	);
	return rows;
}

async function audit(idDeal, action, field, oldV, newV, text) {
	await pool.query(
		`INSERT INTO \`${P}deals_audit_log\` (id_user, user_name, user_ip, entity_type, id_entity, action, field_name, value_old, value_new, description, date_add)
		 VALUES (NULL, '', NULL, 'deal', ?, ?, ?, ?, ?, ?, NOW())`,
		[idDeal, action, field, oldV == null ? null : String(oldV), newV == null ? null : String(newV), text || null]
	);
}

/**
 * Відповідальний з групи (controllers/common/distribute.js): по черзі — той, у кого найдовше не було нових угод;
 * least_loaded — у кого найменше відкритих угод. Додатково: лише в робочий час, мовою клієнта угоди.
 */
async function fromGroup(idGroup, p, d) {
	const [team] = await pool.query(
		`SELECT u.id FROM \`${P}users\` u JOIN \`${P}users_to_groups\` ug ON ug.id_user = u.id AND ug.id_group = ? WHERE u.active = 1`,
		[idGroup]
	);
	if (!team.length) return null;
	let idLang = null;
	if (p.by_language && d.id_client) {
		const [[c]] = await pool.query(`SELECT id_lang FROM \`${P}clients\` WHERE id = ?`, [d.id_client]);
		idLang = c ? c.id_lang : null;
	}
	const r = await require("../common/distribute").pick(
		team.map((x) => x.id),
		{
			mode: p.assign === "least_loaded" ? "least_loaded" : "round",
			schedule: !!p.by_schedule,
			idLang,
			load: async (ids) => {
				const [rows] = await pool.query(
					`SELECT d.id_user, COUNT(*) AS n FROM \`${P}deals\` d JOIN \`${P}deals_stage\` s ON s.id = d.id_stage AND s.stage_type = 'open'
					  WHERE d.active = 1 AND d.id_user IN (?) GROUP BY d.id_user`,
					[ids]
				);
				return new Map(rows.map((x) => [Number(x.id_user), Number(x.n)]));
			},
			last: async (ids) => {
				const [rows] = await pool.query(`SELECT id_user, UNIX_TIMESTAMP(MAX(date_add)) AS t FROM \`${P}deals\` WHERE id_user IN (?) GROUP BY id_user`, [ids]);
				return new Map(rows.map((x) => [Number(x.id_user), Number(x.t)]));
			},
		}
	);
	return r ? r.id : null;
}

async function act(type, p, d, ctx) {
	switch (type) {
		case "deals_task": {
			const due = Number(p.due_hours) ? new Date(Date.now() + Number(p.due_hours) * 3600000).toISOString().slice(0, 10) : null;
			await require("../projects/ref-tasks").add("deal", d.id, { title: ctx.render(p.title), description: ctx.render(p.text) || null, id_user: d.id_user, date_due: due }, d.id_user || null);
			return "ok";
		}
		case "deals_manager": {
			if (p.only_empty && d.id_user) return "skip";
			const to = p.assign === "round" || p.assign === "least_loaded" ? await fromGroup(parseInt(p.group, 10), p, d) : parseInt(p.user, 10);
			if (!to || Number(d.id_user) === to) return "skip";
			const [[u]] = await pool.query(`SELECT id FROM \`${P}users\` WHERE id = ? AND active = 1`, [to]);
			if (!u) throw new Error("user");
			await pool.query(`UPDATE \`${P}deals\` SET id_user = ?, date_edit = NOW() WHERE id = ?`, [to, d.id]);
			await audit(d.id, "update", "id_user", d.id_user, to, ctx.name);
			require("../notifications")
				.notify({ type: "deals.assigned", channels: ["inapp"], audience: { user: to }, key: `deals_assigned_${d.id}_${to}`, payload: { title: title(d), message: ctx.name, url: url(d) } })
				.catch(() => {});
			d.id_user = to;
			return "ok";
		}
		case "deals_stage": {
			if (Number(d.id_stage) === Number(p.stage)) return "skip";
			await require("../deals/items").changeStage(d.id, { id_stage: Number(p.stage), note: ctx.name }, { id: null, lastName: "", firstName: ctx.name }, null, ctx.depth + 1);
			return "ok";
		}
		case "deals_probability": {
			const v = Math.min(100, Math.max(0, parseInt(p.probability, 10) || 0));
			if (Number(d.probability) === v) return "skip";
			await pool.query(`UPDATE \`${P}deals\` SET probability = ?, probability_override = 1, amount_weighted = amount_final * ? / 100, date_edit = NOW() WHERE id = ?`, [v, v, d.id]);
			await audit(d.id, "update", "probability", d.probability, v, ctx.name);
			d.probability = v;
			return "ok";
		}
		case "deals_note": {
			const text = ctx.render(p.text).trim();
			if (!text) return "skip";
			await audit(d.id, "note", null, null, null, text);
			return "ok";
		}
		case "deals_project": {
			const [[x]] = await pool.query(`SELECT id FROM \`${P}projects\` WHERE id_deal = ? AND deleted_at IS NULL LIMIT 1`, [d.id]);
			if (x) return "skip";
			await require("../projects/projects").create({ name: d.title || "#" + d.id, id_deal: d.id, id_client: d.id_client || null, id_owner: d.id_user || null, id_template: parseInt(p.template, 10) || null }, d.id_user || null);
			return "ok";
		}
	}
	return "skip";
}

async function after(d, ctx) {
	await audit(d.id, "automation", null, null, null, ctx.name).catch(() => {});
}

module.exports = { key: "deals", events, fields, actions, varKeys, dicts, load, value, vars, payload, responsible, title, url, matches, idle, act, after };
