"use strict";

/**
 * Рушій автоматизацій "тригер → умови → дії" для всіх сутностей (Налаштування → Автоматизації).
 *
 * Сутність (provider) описує свої події, поля для умов, дії й змінні: controllers/automation/orders.js — зразок.
 * Модулі й інші розділи додають свої сутності через register(provider).
 *
 * Виконання:
 *   emit(entity, event, id, extra) — з місця, де сталася подія (після commit); ніколи не кидає помилку.
 *   Для кожної ввімкненої автоматизації з таким тригером — прохід схемою від тригера: if — гілка "так" або "ні",
 *   дія — виконати й іти далі; wait — гілка відкладається (automations_runs: status waiting, pending, waiting_until).
 *   Відкладені гілки продовжує фоновий обробник (start, лише ведучий процес): забір FOR UPDATE SKIP LOCKED,
 *   перед продовженням сутність читається заново (видалена — запуск зупиняється), вимкнена автоматизація — теж.
 *   Вузол, до якого ведуть дві гілки, виконується один раз. Ланцюжки (дія викликала нову подію) — не глибше MAX_DEPTH.
 *   У журнал (automations_runs) — запуски, де дійшло до дії, паузи або помилки.
 *   Події облікових розділів рушій знаходить у таблицях сам — streams.js (provider.watch, provider.levels).
 *   Помилки: вебхук повторюється сам (RETRY_MIN), інші дії — кнопкою "Повторити" (retryRun, лише кроки з помилкою);
 *   авторові автоматизації раз на добу надходить сповіщення про помилки.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const G = require("./graph");
const streams = require("./streams");
const { safeFetch } = require("../../helpers/security");

const P = config.get("configDatabase").prefix;
const T = { rules: `\`${P}automations\``, runs: `\`${P}automations_runs\``, versions: `\`${P}automations_versions\`` };
const MAX_DEPTH = 3;
const MAX_STEPS = 200;
const TICK_MS = 30000;
const WEBHOOK_TIMEOUT_MS = 10000;
const RETRY_MIN = [2, 15, 60];
/** Помилки, після яких вебхук варто повторити: немає відповіді, збій або перевантаження сервера адресата */
const transient = (msg) => !/^(http_(?!408|425|429|5)|bad|private|url)/.test(String(msg));

const providers = {};

/* ─── Таблиці й право доступу ───
 * Створюються самі при першому запуску (як modules_state у модулів): так вони з'являються і в базі, з якої
 * генерується database.sql, і в уже встановлених системах. Право settings.automations — у розділі "Налаштування",
 * назви — усіма мовами системи, повні права — групі Адміністратор (id 1).
 */
const PAGE_NAMES = { en: "Automations", uk: "Автоматизації", de: "Automatisierungen", fr: "Automatisations", es: "Automatizaciones", it: "Automazioni", pt: "Automações", nl: "Automatiseringen", pl: "Automatyzacje", zh: "自动化", ja: "オートメーション", ko: "자동화" };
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
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.rules} (
	  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
	  \`name\` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`entity\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'orders, leads, conversations, carts, clients, deals, tasks (controllers/automation)',
	  \`trigger_event\` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`status\` tinyint(1) NOT NULL DEFAULT '1',
	  \`graph\` json NOT NULL COMMENT 'схема редактора (Drawflow)',
	  \`compiled\` json NOT NULL COMMENT 'дерево для виконання',
	  \`id_user_add\` int unsigned DEFAULT NULL,
	  \`legacy\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'перенесене старе правило: orders_rules:5, leads_automations:3',
	  \`date_add\` datetime NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  UNIQUE KEY \`uq_legacy\` (\`legacy\`),
	  KEY \`idx_trigger\` (\`status\`,\`entity\`,\`trigger_event\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.runs} (
	  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
	  \`id_automation\` int unsigned NOT NULL,
	  \`entity\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`id_entity\` bigint unsigned NOT NULL,
	  \`event\` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`depth\` tinyint unsigned NOT NULL DEFAULT '0',
	  \`ref\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'один запуск на версію запису (idle: дата зміни / активності)',
	  \`status\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'done | partial | error | waiting | running | stopped',
	  \`steps\` json DEFAULT NULL COMMENT 'виконані кроки: вузол, результат, час',
	  \`seen\` json DEFAULT NULL COMMENT 'уже виконані вузли',
	  \`pending\` json DEFAULT NULL COMMENT 'відкладені гілки: [{ ids, at }]',
	  \`waiting_until\` datetime DEFAULT NULL,
	  \`error\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
	  \`date_add\` datetime NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  KEY \`idx_automation\` (\`id_automation\`,\`id\`),
	  KEY \`idx_wait\` (\`status\`,\`waiting_until\`),
	  KEY \`idx_entity\` (\`entity\`,\`id_entity\`),
	  KEY \`idx_ref\` (\`id_automation\`,\`id_entity\`,\`ref\`),
	  KEY \`idx_date\` (\`date_add\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

	const PG = `\`${P}users_permissions_pages\``;
	let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings.automations'`);
	if (page) return;
	const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings'`);
	await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES ('settings.automations', ?, 30)`, [parent ? parent.id : null]);
	[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings.automations'`);
	if (!page) return;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	for (const l of langs) {
		await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
	}
	await pool.query(
		`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete)
		 SELECT g.id, ?, 1, 1, 1, 1 FROM \`${P}users_groups\` g WHERE g.id = 1`,
		[page.id]
	);
	try {
		require("../authorization/authorization").invalidatePermissions();
	} catch {
		// кеш прав оновиться сам за 30 с
	}
	logging.info({ module: "automation" }, "automations tables and permission page created");
}

/** Додати сутність: { key, events, fields, actions, dicts, load, value, vars, payload, responsible, title, url, matches, act } */
function register(p) {
	if (!p || !p.key) throw new Error("automation provider needs key");
	providers[p.key] = p;
}
register(require("./orders"));
register(require("./leads"));
register(require("./conversations"));
register(require("./carts"));
register(require("./clients"));
register(require("./deals"));
register(require("./tasks"));
// Облік: гроші, рахунки й каси, взаєморозрахунки, залишки, податковий календар, проводки, погодження, документи
for (const p of require("./accounting")) register(p);

/* ─── Додаткові поля в умовах (Налаштування → Додаткові поля) ─── */

// Сутність автоматизацій → сутність додаткових полів (controllers/fields)
const CUSTOM = { orders: "order", leads: "lead", deals: "deal" };
const CF_TYPE = { number: "number", money: "number", percent: "number", boolean: "bool", select: "enum", multiselect: "enum" };
const CF_TTL = 60000;

/** Поля "cf_<код>" дописуються до полів сутності; кеш на хвилину. idLang — для назв і варіантів у редакторі */
async function customFields(p, idLang) {
	const entity = CUSTOM[p.key];
	if (!entity) return { fields: [], dicts: {} };
	const defs = await require("../fields/fields").defs(entity, idLang || 1);
	const fields = defs.map((f) => ({
		key: "cf_" + f.code,
		type: f.type === "formula" ? (f.settings.result === "text" ? "text" : "number") : CF_TYPE[f.type] || "text",
		source: CF_TYPE[f.type] === "enum" ? "cf_" + f.code : undefined,
		custom: true,
		label: f.name,
		code: f.code,
	}));
	const dicts = Object.fromEntries(defs.filter((f) => f.options.length).map((f) => ["cf_" + f.code, f.options.map((o) => ({ id: o.id, name: o.name }))]));
	return { fields, dicts };
}
async function refreshFields(force) {
	for (const p of Object.values(providers)) {
		if (!CUSTOM[p.key]) continue;
		if (!p._baseFields) p._baseFields = p.fields;
		if (!force && p._cfAt && Date.now() - p._cfAt < CF_TTL) continue;
		try {
			const { fields } = await customFields(p, 1);
			p.fields = [...p._baseFields, ...fields];
			p._cfAt = Date.now();
		} catch (e) {
			logging.warn({ module: "automation", err: e }, "custom fields");
		}
	}
}
/** Значення додаткового поля запису: multiselect — масив id варіантів, гроші — сума, адреса — текст, файли й таблиці — кількість */
async function customValue(p, field, o) {
	const codes = await require("../fields/fields").codesOf(CUSTOM[p.key], o.id);
	const v = codes[field.code];
	if (Array.isArray(v) && v.length && typeof v[0] === "object") return String(v.length);
	if (v && typeof v === "object" && !Array.isArray(v)) return "amount" in v ? v.amount : v.text;
	return v;
}

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};
const fmt = (d) => new Date(d).toISOString().slice(0, 19).replace("T", " ");

/* ─── Довідники для редактора ─── */

async function catalog(idLang) {
	await ready();
	const [[users], [groups]] = await Promise.all([
		pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM \`${P}users\` WHERE active = 1 ORDER BY first_name, last_name`),
		pool.query(`SELECT g.id, gl.name FROM \`${P}users_groups\` g LEFT JOIN \`${P}users_groups_lang\` gl ON gl.id_group = g.id AND gl.id_lang = ? ORDER BY g.id`, [idLang]),
	]);
	const entities = [];
	await refreshFields(true);
	for (const p of Object.values(providers)) {
		const own = p.dicts ? await p.dicts(idLang) : {};
		const cf = await customFields(p, idLang).catch(() => ({ fields: [], dicts: {} }));
		const base = p._baseFields || p.fields;
		entities.push({
			key: p.key,
			group: p.group || "main",
			label_key: p.label,
			events: p.events,
			fields: [...base, ...cf.fields, ...G.CONTEXT_FIELDS].map(({ key, type, source, options, context, custom, label, label_key }) => ({ key, type, source, options, context: !!context, label_key, ...(custom ? { custom: true, label } : {}) })),
			actions: Object.entries(p.actions).map(([type, d]) => ({ type, params: d.params, label_key: d.label })),
			vars: p.varKeys || [],
			dicts: { ...own, ...cf.dicts, users, groups },
		});
	}
	return { entities, common: G.COMMON, ops: G.OPS };
}

/* ─── Збереження ─── */

async function list() {
	await ready();
	const [rows] = await pool.query(
		`SELECT a.id, a.name, a.entity, a.trigger_event, a.status, a.date_edit,
		        (SELECT COUNT(*) FROM ${T.runs} r WHERE r.id_automation = a.id) AS runs,
		        (SELECT COUNT(*) FROM ${T.runs} r WHERE r.id_automation = a.id AND r.status = 'waiting') AS waiting,
		        (SELECT COUNT(*) FROM ${T.runs} r WHERE r.id_automation = a.id AND r.status IN ('partial', 'error') AND r.date_add > NOW() - INTERVAL 7 DAY) AS failed,
		        (SELECT MAX(date_add) FROM ${T.runs} r WHERE r.id_automation = a.id) AS last_run
		   FROM ${T.rules} a ORDER BY a.entity, a.id`
	);
	return rows;
}

async function get(id) {
	await ready();
	const [[r]] = await pool.query(`SELECT id, name, entity, status, graph FROM ${T.rules} WHERE id = ?`, [id]);
	if (!r) throw httpErr(404, "automations.e.not_found");
	return { ...r, graph: json(r.graph, null) };
}

async function save(id, b, idUser) {
	await ready();
	const name = String(b.name || "").trim().slice(0, 128);
	if (!name) throw httpErr(400, "automations.e.name");
	await refreshFields(true);
	const compiled = G.compile(b.graph, providers);
	const status = b.status === undefined || Number(b.status) ? 1 : 0;
	const row = [name, compiled.entity, compiled.event, status, JSON.stringify(b.graph), JSON.stringify(compiled)];
	if (id) {
		// Версія: попередній стан сценарію зберігається перед зміною (якщо граф або назва змінились)
		await versionsSchema();
		await pool.query(
			`INSERT INTO ${T.versions} (id_automation, name, graph, id_user, date_add)
			 SELECT a.id, a.name, a.graph, ?, NOW() FROM ${T.rules} a WHERE a.id = ? AND (a.graph <> CAST(? AS JSON) OR a.name <> ?)`,
			[idUser || null, id, JSON.stringify(b.graph), name]
		);
		await pool.query(`DELETE FROM ${T.versions} WHERE id_automation = ? AND id NOT IN (SELECT id FROM (SELECT id FROM ${T.versions} WHERE id_automation = ? ORDER BY id DESC LIMIT 50) k)`, [id, id]);
		const [r] = await pool.query(`UPDATE ${T.rules} SET name = ?, entity = ?, trigger_event = ?, status = ?, graph = ?, compiled = ?, date_edit = NOW() WHERE id = ?`, [...row, id]);
		if (!r.affectedRows) throw httpErr(404, "automations.e.not_found");
		return id;
	}
	const [r] = await pool.query(`INSERT INTO ${T.rules} (name, entity, trigger_event, status, graph, compiled, id_user_add, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`, [...row, idUser || null]);
	return r.insertId;
}

/* ─── Версії сценаріїв ─── */
let versionsReady = false;
async function versionsSchema() {
	if (versionsReady) return;
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.versions} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_automation INT UNSIGNED NOT NULL,
	  name VARCHAR(128) NOT NULL,
	  graph JSON NOT NULL,
	  id_user INT UNSIGNED NULL COMMENT 'хто зберіг нову версію (замінив цю)',
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_automation (id_automation, id)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	versionsReady = true;
}

async function versions(id) {
	await versionsSchema();
	const [rows] = await pool.query(
		`SELECT v.id, v.name, v.date_add, TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS user
		   FROM ${T.versions} v LEFT JOIN ${P}users u ON u.id = v.id_user WHERE v.id_automation = ? ORDER BY v.id DESC LIMIT 50`,
		[id]
	);
	return { rows };
}

/** Граф версії — для відкриття в редакторі (збереження — звичайним "Зберегти") */
async function version(id, idVersion) {
	await versionsSchema();
	const [[v]] = await pool.query(`SELECT name, graph FROM ${T.versions} WHERE id = ? AND id_automation = ?`, [idVersion, id]);
	if (!v) throw httpErr(404, "automations.e.not_found");
	return { name: v.name, graph: json(v.graph, null) };
}

/**
 * Тестовий прогін: сценарій з редактора (можна незбережений) на реальному записі — умови перевіряються,
 * дії й очікування не виконуються, нічого не записується. b: { graph, id_entity }
 */
async function dryRun(b) {
	await ready();
	await refreshFields(true);
	const compiled = G.compile(b.graph, providers);
	const provider = providers[compiled.entity];
	if (!provider) throw httpErr(400, "automations.e.not_found");
	// Без номера — останній запис розділу (провайдери обліку): їхні внутрішні номери людина не бачить
	const idEntity = parseInt(b.id_entity, 10) || (provider.sample ? await provider.sample() : 0) || 0;
	const o = await provider.load(idEntity);
	if (!o) throw httpErr(404, "automations.e.dry_not_found");
	const rule = { id: 0, name: "dry-run", compiled, depth: 0 };
	const state = { seen: new Set(), pending: [], steps: [] };
	const ctx = { ...context(rule, provider, o, compiled.event, 0), dry: true };
	await walk(compiled, compiled.start, o, ctx, state);
	return { title: provider.title(o), steps: state.steps };
}

async function setStatus(id, status) {
	await ready();
	await pool.query(`UPDATE ${T.rules} SET status = ?, date_edit = NOW() WHERE id = ?`, [status ? 1 : 0, id]);
	if (!status) await streams.forget(id);
}

async function remove(id) {
	await ready();
	await pool.query(`DELETE FROM ${T.runs} WHERE id_automation = ?`, [id]);
	await pool.query(`DELETE FROM ${T.rules} WHERE id = ?`, [id]);
	await streams.forget(id);
}

/** Журнал запусків автоматизації */
async function runs(id, limit = 50) {
	await ready();
	const [rows] = await pool.query(`SELECT id, entity, id_entity, status, steps, error, waiting_until, date_add, date_edit FROM ${T.runs} WHERE id_automation = ? ORDER BY id DESC LIMIT ?`, [id, limit]);
	const p = rows.length ? providers[rows[0].entity] : null;
	const urls = new Map();
	for (const id of new Set(rows.map((r) => Number(r.id_entity)))) {
		// Адреса облікового запису залежить від його даних (контрагент, організація), тому він читається
		const o = p && p.group === "accounting" ? await p.load(id).catch(() => null) : { id };
		if (p && o) urls.set(id, p.url(o));
	}
	return rows.map((r) => ({ ...r, steps: json(r.steps, []), can_retry: ["partial", "error", "waiting"].includes(r.status) && failedNodes(json(r.steps, [])).length > 0, url: urls.get(Number(r.id_entity)) || null }));
}

/** Зупинити відкладений запуск */
async function stopRun(idRun) {
	await ready();
	await pool.query(`UPDATE ${T.runs} SET status = 'stopped', pending = NULL, waiting_until = NULL, date_edit = NOW() WHERE id = ? AND status = 'waiting'`, [idRun]);
}

/**
 * Повторити кроки запуску, що закінчились помилкою. Виконані кроки не повторюються: у seen лишаються всі вузли, крім помилкових.
 * Кроки після помилкового вже виконались своєю чергою, тому повторюється лише сам крок.
 */
async function retryRun(idRun) {
	await ready();
	const [[r]] = await pool.query(`SELECT * FROM ${T.runs} WHERE id = ?`, [idRun]);
	if (!r) throw httpErr(404, "automations.e.not_found");
	const failed = failedNodes(json(r.steps, []));
	if (!["partial", "error", "waiting"].includes(r.status) || !failed.length) throw httpErr(409, "automations.e.nothing_to_retry");
	const seen = json(r.seen, []).filter((x) => !failed.includes(String(x)));
	const pending = [...json(r.pending, []).filter((p) => !p.ids.every((x) => failed.includes(String(x)))), { ids: failed, at: Date.now() }];
	const [u] = await pool.query(`UPDATE ${T.runs} SET status = 'waiting', seen = ?, pending = ?, waiting_until = NOW(), error = NULL, date_edit = NOW() WHERE id = ? AND status = ?`, [JSON.stringify(seen), JSON.stringify(pending), idRun, r.status]);
	if (!u.affectedRows) throw httpErr(409, "automations.e.nothing_to_retry");
	setImmediate(drain);
}
/** Вузли, останній результат яких — помилка */
function failedNodes(steps) {
	const last = new Map();
	for (const s of steps) if (s.n && !["if", "wait"].includes(s.t)) last.set(String(s.n), s.r);
	return [...last].filter(([, r]) => r === "error").map(([n]) => n);
}

/* ─── Спільні дії ─── */

async function common(type, d, o, ctx) {
	const p = ctx.provider;
	switch (type) {
		case "a_notify": {
			let audience = null;
			if (d.to === "responsible") audience = p.responsible(o) ? { user: Number(p.responsible(o)) } : null;
			else if (d.to === "user") audience = { user: Number(d.user) };
			else if (d.to === "group") audience = { group: Number(d.group) };
			if (!audience) return "skip";
			await require("../notifications").notify({
				type: "automation",
				channels: ["inapp"],
				audience,
				priority: 6,
				payload: { title: ctx.name, name: p.title(o), message: ctx.render(d.text), url: p.url(o), at: Date.now() },
			});
			return "ok";
		}
		case "a_task": {
			const idUser = d.to === "responsible" ? p.responsible(o) : Number(d.user);
			if (!idUser) return "skip";
			const conn = await pool.getConnection();
			try {
				await conn.beginTransaction();
				const link = (process.env.APP_URL || "").replace(/\/$/, "") + p.url(o);
				await require("../calendar/tasks").createTask(
					{ idUser, title: ctx.render(d.title), description: [ctx.render(d.text), link].filter(Boolean).join("\n\n"), start: new Date(Date.now() + (Number(d.due_hours) || 0) * 3600000), reminderMinutes: 15 },
					conn
				);
				await conn.commit();
			} catch (e) {
				await conn.rollback().catch(() => {});
				throw e;
			} finally {
				conn.release();
			}
			return "ok";
		}
		case "a_webhook": {
			// Та сама перевірка адреси, що у вебхуках лідів: лише http(s) і не внутрішня мережа
			const bad = await require("../leads/webhooks").checkUrl(d.url);
			if (bad) throw new Error(bad);
			const body = JSON.stringify({ event: ctx.event, automation: { id: ctx.id, name: ctx.name }, entity: p.key, id: o.id, data: p.payload(o), sent_at: new Date().toISOString() });
			const headers = { "Content-Type": "application/json", "User-Agent": "GrowthContour-Automations/1.0", "X-GC-Event": p.key + "." + ctx.event, "X-GC-Timestamp": String(Math.floor(Date.now() / 1000)) };
			if (d.secret) headers["X-GC-Signature"] = "sha256=" + crypto.createHmac("sha256", d.secret).update(body).digest("hex");
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), WEBHOOK_TIMEOUT_MS);
			try {
				const r = await safeFetch(d.url, { method: "POST", headers, body, signal: ctrl.signal, redirect: "manual" });
				if (r.status < 200 || r.status >= 300) throw new Error("http_" + r.status);
			} catch (e) {
				throw new Error(e.name === "AbortError" ? "timeout" : String(e.message || e).slice(0, 200));
			} finally {
				clearTimeout(timer);
			}
			return "ok";
		}
	}
	return "skip";
}

/* ─── Виконання ─── */

/**
 * Пройти гілки від ids. state: { seen: Set, pending: [{ ids, at }], steps: [] }.
 * ctx: { id, name, event, depth, provider, render }.
 */
async function walk(compiled, ids, o, ctx, state) {
	for (const id of ids) {
		const n = compiled.nodes[id];
		if (!n || state.seen.has(id) || state.steps.length >= MAX_STEPS) continue;
		state.seen.add(id);
		if (n.kind === "if") {
			if (String(n.data.field || "").startsWith("cf_")) await refreshFields(false);
			const field = [...ctx.provider.fields, ...G.CONTEXT_FIELDS].find((f) => f.key === n.data.field);
			let yes = false;
			try {
				if (field && field.custom) {
					// Додаткове поле: список кількох варіантів — умова справджується, якщо підходить хоча б один (для "не" — жоден)
					const actual = await customValue(ctx.provider, field, o);
					const negative = ["neq", "not_in", "not_contains"].includes(n.data.op);
					if (Array.isArray(actual)) {
						if (n.data.op === "empty") yes = !actual.length;
						else if (n.data.op === "not_empty") yes = actual.length > 0;
						else yes = negative ? actual.every((v) => G.test(field, n.data.op, v, n.data.value)) : actual.some((v) => G.test(field, n.data.op, v, n.data.value));
					} else yes = G.test(field, n.data.op, actual, n.data.value);
				} else yes = !!field && G.test(field, n.data.op, field.context ? contextValue(field.key) : await ctx.provider.value(field.key, o), n.data.value);
			} catch (e) {
				logging.error(e);
			}
			state.steps.push({ n: id, t: "if", r: yes ? "yes" : "no", at: fmt(Date.now()) });
			await walk(compiled, yes ? n.next : n.no, o, ctx, state);
			continue;
		}
		if (n.kind === "wait" && ctx.dry) {
			// Тестовий прогін: очікування не ставимо, показуємо подальший шлях одразу
			state.steps.push({ n: id, t: "wait", r: "until", until: fmt(G.waitUntil(n.data)), at: fmt(Date.now()) });
			await walk(compiled, n.next, o, ctx, state);
			continue;
		}
		if (n.kind === "wait") {
			const at = G.waitUntil(n.data);
			state.pending.push({ ids: n.next, at: at.getTime() });
			state.steps.push({ n: id, t: "wait", r: "until", until: fmt(at), at: fmt(Date.now()) });
			continue;
		}
		let r;
		let error = null;
		try {
			// Тестовий прогін: дії не виконуються, лише позначаються
			r = ctx.dry ? "dry" : n.type.startsWith("a_") ? await common(n.type, n.data, o, ctx) : await ctx.provider.act(n.type, n.data, o, ctx);
		} catch (e) {
			r = "error";
			error = String(e.message || e).slice(0, 300);
			logging.warn({ module: "automation", automation: ctx.id, node: n.type, err: e }, "action failed");
		}
		state.steps.push({ n: id, t: n.type, r, at: fmt(Date.now()), ...(error ? { e: error } : {}) });
		if (r === "error" && n.type === "a_webhook" && transient(error)) {
			// Адресат тимчасово недоступний: крок повториться сам, решта схеми йде далі
			const tries = state.steps.filter((s) => s.n === id && s.r === "error").length;
			if (tries <= RETRY_MIN.length) (state.seen.delete(id), state.pending.push({ ids: [id], at: Date.now() + RETRY_MIN[tries - 1] * 60000 }));
		}
		await walk(compiled, n.next, o, ctx, state);
	}
}

/** Поля, спільні для всіх сутностей: день тижня (1 — понеділок) і час доби на сервері */
function contextValue(key) {
	const now = new Date();
	if (key === "weekday") return String(now.getDay() === 0 ? 7 : now.getDay());
	if (key === "time") return String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
	return null;
}

function context(rule, provider, o, event, depth) {
	const vars = provider.vars(o);
	return { id: rule.id, name: rule.name, event, depth, provider, render: (text) => G.render(text, vars) };
}

/** Зберегти стан запуску: новий рядок або оновлення; нічого не сталося — нічого не пишемо */
async function persist(runId, rule, idEntity, state, error, ref) {
	const pending = state.pending.length ? state.pending : null;
	const failed = failedNodes(state.steps);
	const status = error ? "error" : pending ? "waiting" : failed.length ? "partial" : "done";
	if (status === "error" || status === "partial") notifyFailed(rule, error || (state.steps.filter((s) => s.r === "error").pop() || {}).e).catch((e) => logging.error(e));
	const until = pending ? fmt(Math.min(...pending.map((x) => x.at))) : null;
	const steps = JSON.stringify(state.steps.slice(-MAX_STEPS));
	const seen = JSON.stringify([...state.seen]);
	if (runId) {
		await pool.query(`UPDATE ${T.runs} SET status = ?, steps = ?, seen = ?, pending = ?, waiting_until = ?, error = ?, date_edit = NOW() WHERE id = ?`, [status, steps, seen, pending ? JSON.stringify(pending) : null, until, error, runId]);
		return;
	}
	if (!state.steps.length && !error) return;
	await pool.query(
		`INSERT INTO ${T.runs} (id_automation, entity, id_entity, event, depth, ref, status, steps, seen, pending, waiting_until, error, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
		[rule.id, rule.compiled.entity, idEntity, rule.compiled.event, rule.depth || 0, ref || null, status, steps, seen, pending ? JSON.stringify(pending) : null, until, error]
	);
}

/** Помилка автоматизації — авторові, не частіше ніж раз на добу */
async function notifyFailed(rule, message) {
	const [[a]] = await pool.query(`SELECT id_user_add FROM ${T.rules} WHERE id = ?`, [rule.id]);
	if (!a || !a.id_user_add) return;
	const locale = process.env.APP_LOCALE || "uk";
	await require("../notifications").notify({
		type: "automation",
		channels: ["inapp"],
		audience: { user: Number(a.id_user_add) },
		key: `automation_failed_${rule.id}_${fmt(Date.now()).slice(0, 10)}`,
		priority: 7,
		payload: { title: require("../../config/i18n/i18n").__({ phrase: "automations.n_failed", locale }, { name: rule.name }), message: String(message || ""), url: `/settings/automations/?id=${rule.id}`, at: Date.now() },
	});
}

/** Один запуск автоматизації для запису o; true — дійшло до дії */
async function runRule(rule, provider, o, event, extra) {
	const state = { seen: new Set(), pending: [], steps: [] };
	const ctx = context(rule, provider, o, event, rule.depth);
	let error = null;
	try {
		await walk(rule.compiled, rule.compiled.start, o, ctx, state);
	} catch (e) {
		error = String(e.message || e).slice(0, 500);
		logging.error(e);
	}
	await persist(null, rule, o.id, state, error, extra.ref).catch((e) => logging.error(e));
	if (state.pending.length) kick();
	const acted = state.steps.some((x) => x.r === "ok");
	if (acted && provider.after) await provider.after(o, ctx).catch((e) => logging.error(e));
	return acted;
}

/**
 * Подія сутності → автоматизації з таким тригером. Ніколи не кидає помилку.
 * extra: { depth } — ланцюжок, { to } — новий статус, { ref } — ключ "один запуск на версію" (idle).
 * Повертає кількість запусків, де дійшло до дії (сторінка ліда чекає на них, щоб показати актуальний лід).
 */
async function emit(entity, event, id, extra = {}) {
	let n = 0;
	try {
		await ready();
		const provider = providers[entity];
		if (!provider) return 0;
		// Вихідні вебхуки публічного API — на кожну подію, незалежно від автоматизацій
		require("../api/webhooks").fire(provider, event, id, extra);
		const depth = Number(extra.depth) || 0;
		if (depth > MAX_DEPTH) return 0;
		const [rules] = await pool.query(`SELECT id, name, compiled FROM ${T.rules} WHERE status = 1 AND entity = ? AND trigger_event = ? ORDER BY id`, [entity, event]);
		if (!rules.length) return 0;
		const o = await provider.load(id);
		if (!o) return 0;
		for (const r of rules) {
			const rule = { id: r.id, name: r.name, compiled: json(r.compiled, null), depth };
			if (!rule.compiled || !rule.compiled.nodes) continue;
			if (provider.matches && !provider.matches(event, rule.compiled.filter, extra, o)) continue;
			if (await runRule(rule, provider, o, event, extra)) n++;
		}
	} catch (e) {
		logging.error(e);
	}
	return n;
}

/**
 * Тригери "без змін N днів" (подія idle): сутність сама знаходить записи (provider.idle), рушій запускає по одному разу
 * на версію запису (ref). Викликає фонова служба сутності.
 */
async function scanIdle(entity) {
	await ready();
	const provider = providers[entity];
	if (!provider) return;
	// idle і інші події, які сутність знаходить сама за розкладом (provider.polled: { подія: пошук })
	const scans = { ...(provider.idle ? { idle: provider.idle } : {}), ...(provider.polled || {}), ...(provider.levels || {}) };
	for (const [event, find] of Object.entries(scans)) {
		const [rules] = await pool.query(`SELECT id, name, compiled FROM ${T.rules} WHERE status = 1 AND entity = ? AND trigger_event = ? ORDER BY id`, [entity, event]);
		for (const r of rules) {
			const rule = { id: r.id, name: r.name, compiled: json(r.compiled, null), depth: 0 };
			if (!rule.compiled || !rule.compiled.nodes) continue;
			if (provider.levels && provider.levels[event]) {
				await streams.levels(provider, rule, event, async (id, ref) => {
					const o = await provider.load(id);
					if (o) await runRule(rule, provider, o, event, { ref });
				});
				continue;
			}
			if (provider.every && !due(rule, event, provider.every[event])) continue;
			for (const row of provider.every ? await fresh(rule, await find(rule)) : await find(rule)) {
				const o = await provider.load(row.id);
				if (!o) continue;
				const ref = String(row.ref);
				const state = await runRule(rule, provider, o, event, { ref });
				// Умова не пройшла і кроків не записано — позначаємо версію, щоб не перевіряти щоразу
				if (!state) await pool.query(`INSERT INTO ${T.runs} (id_automation, entity, id_entity, event, depth, ref, status, date_add, date_edit) SELECT ?, ?, ?, ?, 0, ?, 'done', NOW(), NOW() FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM ${T.runs} WHERE id_automation = ? AND id_entity = ? AND ref = ?)`, [rule.id, entity, o.id, event, ref, rule.id, o.id, ref]);
			}
		}
	}
}

/** Важкі пошуки (борги, податки): не частіше ніж раз на every мс; змінені налаштування тригера — одразу */
const scanned = new Map();
function due(rule, event, every) {
	const mark = JSON.stringify([rule.compiled.params, rule.compiled.filter]);
	const last = scanned.get(`${rule.id}:${event}`);
	if (every && last && last.mark === mark && Date.now() - last.at < every) return false;
	scanned.set(`${rule.id}:${event}`, { mark, at: Date.now() });
	return true;
}
/** Записи, для яких автоматизація з цим ref ще не запускалась */
async function fresh(rule, rows) {
	const out = [];
	for (let i = 0; i < rows.length && out.length < 200; i += 500) {
		const part = rows.slice(i, i + 500);
		const [done] = await pool.query(`SELECT id_entity, ref FROM ${T.runs} WHERE id_automation = ? AND id_entity IN (?) AND ref IS NOT NULL`, [rule.id, part.map((r) => r.id)]);
		const have = new Set(done.map((x) => `${x.id_entity}:${x.ref}`));
		out.push(...part.filter((r) => !have.has(`${r.id}:${r.ref}`)));
	}
	return out.slice(0, 200);
}
/** Чи є кому реагувати на події сутності: ввімкнена автоматизація або вебхук */
async function subscribed(entity, events) {
	const [[r]] = await pool.query(`SELECT id FROM ${T.rules} WHERE status = 1 AND entity = ? AND trigger_event IN (?) LIMIT 1`, [entity, events]);
	return !!r || (await require("../api/webhooks").listens(entity, events));
}
let watchBusy = false;
async function watchAll() {
	if (watchBusy) return;
	watchBusy = true;
	try {
		await ready();
		await streams.tick(providers, subscribed, emit);
	} catch (e) {
		logging.error(e);
	} finally {
		watchBusy = false;
	}
}

/* ─── Перенесення старих правил (один раз, ведучий процес) ─── */

/**
 * Правила замовлень (orders_rules) і автоматизації лідів (leads_automations) → automations.
 * Кожне старе правило переноситься рівно один раз (UNIQUE legacy = "orders_rules:5"), разом із журналом;
 * правило, що не пройшло перевірку нової схеми, — вимкненим (відкрити й виправити в редакторі).
 */
async function migrateLegacy() {
	await ready();
	const has = async (t) => Number((await pool.query(`SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [P + t]))[0][0].n) > 0;
	const put = async (legacy, name, entity, event, status, graph, dateAdd) => {
		let compiled = null;
		try {
			compiled = G.compile(graph, providers);
		} catch (e) {
			logging.warn({ module: "automation", legacy, err: e }, "legacy rule moved disabled");
		}
		const [r] = await pool.query(`INSERT IGNORE INTO ${T.rules} (name, entity, trigger_event, status, graph, compiled, legacy, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`, [
			String(name).slice(0, 128),
			entity,
			compiled ? compiled.event : event,
			compiled ? (Number(status) ? 1 : 0) : 0,
			JSON.stringify(graph),
			JSON.stringify(compiled || {}),
			legacy,
			dateAdd || new Date(),
		]);
		return r.affectedRows ? r.insertId : null;
	};
	if (await has("orders_rules")) {
		const [rows] = await pool.query(`SELECT * FROM \`${P}orders_rules\` ORDER BY id`);
		for (const r of rows) {
			const id = await put("orders_rules:" + r.id, r.name, "orders", r.trigger_event, r.status, G.fromOrdersRule(json(r.graph, {})), r.date_add);
			if (id && (await has("orders_rules_log")))
				await pool.query(
					`INSERT INTO ${T.runs} (id_automation, entity, id_entity, event, depth, status, error, date_add, date_edit)
					 SELECT ?, 'orders', l.id_order, ?, 0, CASE l.result WHEN 'ok' THEN 'done' WHEN 'partial' THEN 'partial' ELSE 'error' END, l.error, l.date_add, l.date_add
					   FROM \`${P}orders_rules_log\` l WHERE l.id_rule = ?`,
					[id, r.trigger_event, r.id]
				);
		}
	}
	if (await has("leads_automations")) {
		const [rows] = await pool.query(
			`SELECT a.*, COALESCE((SELECT al.name FROM \`${P}leads_automations_lang\` al WHERE al.id_automation = a.id ORDER BY al.id_lang = (SELECT l.id FROM \`${P}languages\` l WHERE l.iso = ? LIMIT 1) DESC, al.id_lang LIMIT 1), CONCAT('#', a.id)) AS name
			   FROM \`${P}leads_automations\` a ORDER BY a.sort, a.id`,
			[process.env.APP_LOCALE || "en"]
		);
		for (const r of rows) {
			const a = { trigger: json(r.trigger, {}), conditions: json(r.conditions, {}), actions: json(r.actions, []), delay_min: r.delay_min };
			const id = await put("leads_automations:" + r.id, r.name, "leads", a.trigger.event, r.is_active, G.fromLeadsAutomation(a), r.date_add);
			if (id && (await has("leads_automations_log")))
				await pool.query(
					`INSERT INTO ${T.runs} (id_automation, entity, id_entity, event, depth, ref, status, error, date_add, date_edit)
					 SELECT ?, 'leads', g.id_lead, COALESCE(JSON_UNQUOTE(JSON_EXTRACT(g.trigger_data, '$.event')), ?), g.depth, JSON_UNQUOTE(JSON_EXTRACT(g.trigger_data, '$.since')),
					        CASE g.result WHEN 'success' THEN 'done' WHEN 'skipped' THEN 'stopped' WHEN 'error' THEN 'error' ELSE 'stopped' END, g.error, g.date_add, g.date_add
					   FROM \`${P}leads_automations_log\` g WHERE g.id_automation = ?`,
					[id, a.trigger.event || "created", r.id]
				);
		}
	}
}

/* ─── Відкладені гілки ─── */

async function resume(row) {
	const state = { seen: new Set(json(row.seen, [])), pending: json(row.pending, []), steps: json(row.steps, []) };
	const [[a]] = await pool.query(`SELECT id, name, status, compiled FROM ${T.rules} WHERE id = ?`, [row.id_automation]);
	const provider = providers[row.entity];
	const stop = async (why) => {
		state.steps.push({ n: null, t: "stop", r: why, at: fmt(Date.now()) });
		await pool.query(`UPDATE ${T.runs} SET status = 'stopped', steps = ?, pending = NULL, waiting_until = NULL, date_edit = NOW() WHERE id = ?`, [JSON.stringify(state.steps), row.id]);
	};
	if (!a || !Number(a.status) || !provider) return stop("disabled");
	const o = await provider.load(row.id_entity);
	if (!o) return stop("gone");
	const rule = { id: a.id, name: a.name, compiled: json(a.compiled, null), depth: row.depth };
	const now = Date.now();
	const due = state.pending.filter((x) => x.at <= now);
	state.pending = state.pending.filter((x) => x.at > now);
	let error = null;
	try {
		for (const item of due) await walk(rule.compiled, item.ids, o, context(rule, provider, o, row.event, Number(row.depth) || 0), state);
	} catch (e) {
		error = String(e.message || e).slice(0, 500);
		logging.error(e);
	}
	await persist(row.id, rule, row.id_entity, state, error);
}

let timer = null;
let busy = false;
let idleTimer = null;
let watchTimer = null;
const WATCH_MS = 60 * 1000;
let idleBusy = false;

/** Тригери "без змін / без відповіді / без активності" всіх сутностей — раз на IDLE_MS, лише ведучий процес */
const IDLE_MS = 5 * 60 * 1000;
async function idleAll() {
	if (idleBusy) return;
	idleBusy = true;
	try {
		for (const p of Object.values(providers)) if (p.idle || p.polled || p.levels) await scanIdle(p.key).catch((e) => logging.error(e));
	} finally {
		idleBusy = false;
	}
}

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
				[rows] = await conn.query(`SELECT * FROM ${T.runs} WHERE status = 'waiting' AND waiting_until <= NOW() ORDER BY waiting_until LIMIT 20 FOR UPDATE SKIP LOCKED`);
				if (rows.length) await conn.query(`UPDATE ${T.runs} SET status = 'running', date_edit = NOW() WHERE id IN (?)`, [rows.map((r) => r.id)]);
				await conn.commit();
			} catch (e) {
				await conn.rollback().catch(() => {});
				throw e;
			} finally {
				conn.release();
			}
			if (!rows.length) break;
			for (const row of rows) await resume(row).catch((e) => logging.error(e));
		}
	} catch (e) {
		logging.error(e);
	} finally {
		busy = false;
	}
}

function kick() {
	if (timer) setImmediate(drain);
}

/** Фоновий обробник (ведучий процес): запуски, що "зависли" в running після падіння, повертаються в чергу */
function start() {
	if (timer) return;
	ready()
		.then(migrateLegacy)
		.catch((e) => logging.error({ module: "automation", err: e }, "legacy rules migration failed"));
	ready()
		.then(() => pool.query(`UPDATE ${T.runs} SET status = 'waiting', waiting_until = NOW() WHERE status = 'running' AND date_edit < NOW() - INTERVAL 10 MINUTE`))
		.catch((e) => logging.error(e));
	timer = setInterval(drain, TICK_MS);
	timer.unref();
	idleTimer = setInterval(idleAll, IDLE_MS);
	idleTimer.unref();
	watchTimer = setInterval(watchAll, WATCH_MS);
	watchTimer.unref();
	setTimeout(watchAll, 10000).unref();
	setTimeout(drain, 5000).unref();
}

/** Очищення журналу: завершені запуски старші за days; запуски з ref — через рік, бо за ними видно, що запис уже оброблено */
async function prune(days = 90) {
	await ready();
	await pool.query(`DELETE FROM ${T.runs} WHERE status <> 'waiting' AND date_add < NOW() - INTERVAL IF(ref IS NULL, ?, 400) DAY LIMIT 50000`, [days]);
}

// Таблиці й право — одразу при запуску (у кожному процесі; CREATE … IF NOT EXISTS і INSERT IGNORE безпечні паралельно)
setImmediate(() => ready().catch((e) => logging.error({ module: "automation", err: e }, "automations schema")));

module.exports = { register, providers, catalog, list, get, save, versions, version, dryRun, setStatus, remove, runs, stopRun, retryRun, emit, scanIdle, start, kick, prune, migrateLegacy, MAX_DEPTH, _test: { failedNodes, transient } };