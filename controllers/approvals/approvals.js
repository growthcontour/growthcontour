"use strict";

/**
 * Маршрути погодження документів (Налаштування → Маршрути погодження, сторінка "Погодження").
 *
 * Документ, для якого є маршрут, не можна провести, доки його не погоджено: чернетка → на погодженні → погоджено → проведено.
 *   Маршрут  — тип документа (і вид), організація, межі суми в основній валюті, послідовні кроки з погоджувачами.
 *   Подання  — знімок кроків маршруту і відбиток змісту документа (fingerprint). Змінений після погодження документ
 *              погоджується заново: guard() порівнює відбиток. Поки документ на погодженні, його не можна змінити.
 *   Рішення  — погодити / відхилити з коментарем; відхилення завершує погодження. Автор не погоджує свій документ,
 *              якщо маршрут цього не дозволяє. Після останнього погодження документ може проводитись автоматично.
 *
 * Типи документів — реєстр: register(type, { kinds, load, complete, rejected }).
 *   load(id) → { id_organization, kind, title, url, amount, currency, date, content, ready, author } | null
 *     content — усе, що має значення для погодження (з нього рахується відбиток); ready — документ можна подати.
 *   complete(id, req)          — провести погоджений документ (маршрут "провести автоматично").
 *   rejected(id, req, comment) — повернути документ у чернетку (необов'язково).
 * Типи ядра — controllers/approvals/types.js; пакети країн додають свої через sdk.approvals.register.
 *
 *   <prefix>approvals_routes    — маршрути, кроки в JSON
 *   <prefix>approvals           — подання; active_key — один незавершений або чинний розгляд на документ
 *   <prefix>approvals_decisions — рішення
 * Права: settings.approvals — маршрути; approvals (перегляд) — усі погодження. Свої й призначені видно без прав.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");
const engine = require("./engine");

const P = config.get("configDatabase").prefix;
const T = { r: `\`${P}approvals_routes\``, a: `\`${P}approvals\``, d: `\`${P}approvals_decisions\``, u: `\`${P}users\``, g: `\`${P}users_groups_lang\``, org: `\`${P}organizations\`` };
const httpErr = (status, message, vars, extra) => Object.assign(new Error(message), { status, vars, params: vars }, extra || {});
const json = (v, d) => (v == null ? d : typeof v === "string" ? JSON.parse(v) : v);
const me = (req) => Number(req.user.userId || req.user.id);
const PAGES = [
	{ slug: "approvals", parent: "finance", sort: 9, names: { en: "All approvals", uk: "Усі погодження", de: "Alle Freigaben", es: "Todas las aprobaciones", fr: "Toutes les approbations", it: "Tutte le approvazioni", pl: "Wszystkie akceptacje", nl: "Alle goedkeuringen", pt: "Todas as aprovações", ja: "すべての承認", ko: "모든 승인", zh: "全部审批" } },
	{ slug: "settings.approvals", parent: "settings", sort: 60, names: { en: "Approval routes", uk: "Маршрути погодження", de: "Freigabewege", es: "Rutas de aprobación", fr: "Circuits d'approbation", it: "Percorsi di approvazione", pl: "Ścieżki akceptacji", nl: "Goedkeuringsroutes", pt: "Fluxos de aprovação", ja: "承認ルート", ko: "승인 경로", zh: "审批流程" } },
];

/* ═══ Схема і права ═══ */
let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.r} (
				id INT UNSIGNED NOT NULL AUTO_INCREMENT,
				doc_type VARCHAR(48) NOT NULL,
				doc_kind VARCHAR(32) NULL COMMENT 'вид документа (NULL — усі)',
				id_organization INT UNSIGNED NULL COMMENT 'NULL — усі організації',
				name VARCHAR(191) NOT NULL,
				amount_from DECIMAL(18,2) NULL COMMENT 'сума в основній валюті: від (включно)',
				amount_to DECIMAL(18,2) NULL COMMENT 'до (не включно)',
				steps JSON NOT NULL COMMENT '[{name, need, days, approvers:[{user}|{group}]}]',
				allow_author TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'автор може погоджувати свій документ',
				auto_complete TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'провести документ після останнього погодження',
				active TINYINT(1) NOT NULL DEFAULT 1,
				sort INT NOT NULL DEFAULT 0,
				id_user INT UNSIGNED NULL,
				date_add DATETIME NOT NULL,
				date_edit DATETIME NOT NULL,
				PRIMARY KEY (id), KEY idx_type (doc_type, active)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Маршрути погодження документів'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.a} (
				id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
				doc_type VARCHAR(48) NOT NULL,
				doc_kind VARCHAR(32) NULL,
				id_doc BIGINT UNSIGNED NOT NULL,
				active_key VARCHAR(80) NULL COMMENT 'тип:id, доки погодження триває або чинне',
				id_organization INT UNSIGNED NULL,
				id_route INT UNSIGNED NOT NULL,
				route_name VARCHAR(191) NOT NULL,
				title VARCHAR(255) NOT NULL,
				url VARCHAR(255) NULL,
				amount DECIMAL(18,4) NULL,
				currency CHAR(3) NULL,
				fingerprint CHAR(64) NOT NULL COMMENT 'SHA-256 змісту документа під час подання',
				steps JSON NOT NULL COMMENT 'знімок кроків маршруту',
				step TINYINT UNSIGNED NOT NULL DEFAULT 0,
				allow_author TINYINT(1) NOT NULL DEFAULT 0,
				auto_complete TINYINT(1) NOT NULL DEFAULT 0,
				status ENUM('pending','approved','rejected','withdrawn','stale') NOT NULL DEFAULT 'pending',
				comment VARCHAR(500) NULL,
				id_user INT UNSIGNED NULL COMMENT 'хто подав',
				id_author INT UNSIGNED NULL COMMENT 'автор документа',
				date_add DATETIME NOT NULL,
				date_step DATETIME NOT NULL COMMENT 'початок поточного кроку',
				date_done DATETIME NULL,
				reminded DATE NULL,
				PRIMARY KEY (id), UNIQUE KEY uq_active (active_key), KEY idx_doc (doc_type, id_doc), KEY idx_status (status, date_step)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Погодження документів'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.d} (
				id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
				id_approval BIGINT UNSIGNED NOT NULL,
				step TINYINT UNSIGNED NOT NULL,
				approver_key VARCHAR(16) NOT NULL COMMENT 'u5 — користувач, g2 — група',
				id_user INT UNSIGNED NOT NULL,
				decision ENUM('approve','reject') NOT NULL,
				comment VARCHAR(1000) NULL,
				date_add DATETIME NOT NULL,
				PRIMARY KEY (id), UNIQUE KEY uq_row (id_approval, step, approver_key),
				CONSTRAINT \`${P}fk_apd_approval\` FOREIGN KEY (id_approval) REFERENCES ${T.a} (id) ON DELETE CASCADE
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Рішення погоджувачів'`);
			await ensurePages();
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}
async function ensurePages() {
	const PG = `\`${P}users_permissions_pages\``;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	let created = false;
	for (const p of PAGES) {
		const [[have]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.slug]);
		if (have) continue;
		const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.parent]);
		await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, ?)`, [p.slug, parent ? parent.id : null, p.sort]);
		const [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.slug]);
		if (!page) continue;
		for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, p.names[l.iso] || p.names.en]);
		await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
		created = true;
	}
	if (created)
		try {
			require("../authorization/authorization").invalidatePermissions();
		} catch (e) {}
}

/* ═══ Реєстр типів документів ═══ */
const types = new Map();
function register(type, def) {
	if (!/^[a-z][a-z0-9_]{1,47}$/.test(type) || typeof def.load !== "function") throw new Error(`approvals: invalid document type ${type}`);
	types.set(type, { kinds: [], ...def });
}
require("./types")(register);
const typeOf = (type) => {
	const t = types.get(type);
	if (!t) throw httpErr(404, "approvals.e.type");
	return t;
};
/** [{ type, kinds, label (ключ локалі), kindLabel(kind) }] для налаштувань */
const typeList = () => [...types].map(([type, t]) => ({ type, label: t.label || `approvals.type.${type}`, kinds: t.kinds.map((k) => ({ kind: k, label: t.kindLabel ? t.kindLabel(k) : `approvals.kind.${k}` })), can_complete: !!t.complete }));

/** Стабільний JSON (ключі за алфавітом) → SHA-256: той самий зміст дає той самий відбиток */
function stable(v) {
	if (v instanceof Date) return JSON.stringify(v.toISOString());
	if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
	if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
	return JSON.stringify(v === undefined ? null : v);
}
const fingerprint = (content) => crypto.createHash("sha256").update(stable(content)).digest("hex");

/* ═══ Маршрути ═══ */
const routeRow = (r) => ({
	id: Number(r.id), doc_type: r.doc_type, doc_kind: r.doc_kind || null, id_organization: r.id_organization ? Number(r.id_organization) : null, name: r.name,
	amount_from: r.amount_from == null ? null : String(r.amount_from), amount_to: r.amount_to == null ? null : String(r.amount_to), steps: json(r.steps, []),
	allow_author: !!r.allow_author, auto_complete: !!r.auto_complete, active: !!r.active, sort: Number(r.sort),
});
async function routes() {
	await ready();
	const [rows] = await pool.query(`SELECT * FROM ${T.r} ORDER BY doc_type, sort, id`);
	return rows.map(routeRow);
}
const people = async () => {
	const [users] = await pool.query(`SELECT id, TRIM(CONCAT_WS(' ', last_name, first_name)) AS name FROM ${T.u} WHERE active = 1 ORDER BY last_name, first_name`);
	return users.map((u) => ({ id: Number(u.id), name: u.name || `#${u.id}` }));
};
async function groups(idLang) {
	const [rows] = await pool.query(`SELECT g.id, COALESCE((SELECT l.name FROM ${T.g} l WHERE l.id_group = g.id AND l.id_lang = ?), (SELECT l.name FROM ${T.g} l WHERE l.id_group = g.id ORDER BY l.id_lang LIMIT 1)) AS name FROM \`${P}users_groups\` g WHERE g.active = 1 ORDER BY g.id`, [Number(idLang) || 1]);
	return rows.map((g) => ({ id: Number(g.id), name: g.name || `#${g.id}` }));
}

function checkAmount(v) {
	const s = String(v == null ? "" : v).replace(",", ".").trim();
	if (!s) return null;
	if (!money.isNumeric(s) || money.D(s).sign() < 0) throw httpErr(400, "approvals.e.amount");
	return money.D(s).toFixed(2);
}
async function saveRoute(req, b) {
	await ready();
	const def = typeOf(b.doc_type);
	const name = String(b.name || "").trim().slice(0, 191);
	if (!name) throw httpErr(400, "approvals.e.name");
	const kind = b.doc_kind || null;
	if (kind && !def.kinds.includes(kind)) throw httpErr(400, "approvals.e.type");
	const from = checkAmount(b.amount_from);
	const to = checkAmount(b.amount_to);
	if (from !== null && to !== null && !money.D(to).gt(from)) throw httpErr(400, "approvals.e.range");
	const steps = (Array.isArray(b.steps) ? b.steps : []).map((s) => {
		const seen = new Set();
		const approvers = (s.approvers || [])
			.map((a) => (Number(a.user) > 0 ? { user: Number(a.user) } : Number(a.group) > 0 ? { group: Number(a.group) } : null))
			.filter((a) => a && !seen.has(engine.keyOf(a)) && seen.add(engine.keyOf(a)));
		return { name: String(s.name || "").trim().slice(0, 100), need: engine.NEEDS.includes(s.need) ? s.need : "any", days: Math.max(0, Math.min(365, parseInt(s.days, 10) || 0)), approvers };
	});
	if (!steps.length || steps.length > 20) throw httpErr(400, "approvals.e.steps");
	if (steps.some((s) => !s.approvers.length || s.approvers.length > 30)) throw httpErr(400, "approvals.e.approvers");
	const org = Number(b.id_organization) || null;
	const row = [b.doc_type, kind, org, name, from, to, JSON.stringify(steps), b.allow_author ? 1 : 0, b.auto_complete && def.complete ? 1 : 0, b.active === false ? 0 : 1, parseInt(b.sort, 10) || 0];
	if (Number(b.id)) {
		const [r] = await pool.query(`UPDATE ${T.r} SET doc_type = ?, doc_kind = ?, id_organization = ?, name = ?, amount_from = ?, amount_to = ?, steps = ?, allow_author = ?, auto_complete = ?, active = ?, sort = ?, date_edit = NOW() WHERE id = ?`, [...row, Number(b.id)]);
		if (!r.affectedRows) throw httpErr(404, "approvals.e.not_found");
		return { id: Number(b.id) };
	}
	const [r] = await pool.query(`INSERT INTO ${T.r} (doc_type, doc_kind, id_organization, name, amount_from, amount_to, steps, allow_author, auto_complete, active, sort, id_user, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`, [...row, me(req)]);
	return { id: Number(r.insertId) };
}
/** Розпочаті погодження мають знімок кроків, тож видалення маршруту їх не зачіпає */
async function removeRoute(id) {
	await ready();
	const [r] = await pool.query(`DELETE FROM ${T.r} WHERE id = ?`, [Number(id)]);
	if (!r.affectedRows) throw httpErr(404, "approvals.e.not_found");
	return {};
}

/* ═══ Документ і маршрут ═══ */
async function docOf(type, id) {
	const d = await typeOf(type).load(Number(id));
	if (!d) throw httpErr(404, "approvals.e.doc");
	let base = null;
	if (d.amount != null && d.currency) {
		const cur = await require("../orders/currency").getBase();
		if (d.currency === cur) base = String(d.amount);
		else
			try {
				base = (await require("../finance/rates").convert(d.amount, d.currency, cur, d.date)).amount.toString();
			} catch (e) {
				if (!e.status) logging.warn({ module: "approvals", err: e }, "amount in base currency");
			}
	}
	return { ...d, doc_type: type, id: Number(id), amount_base: base, fingerprint: fingerprint(d.content) };
}
async function routeFor(doc) {
	const [rows] = await pool.query(`SELECT * FROM ${T.r} WHERE doc_type = ? AND active = 1`, [doc.doc_type]);
	return rows.length ? engine.pickRoute(rows.map(routeRow), doc) : null;
}
const latest = async (q, type, id, lock = false) => {
	const [[a]] = await q.query(`SELECT * FROM ${T.a} WHERE doc_type = ? AND id_doc = ? ORDER BY id DESC LIMIT 1${lock ? " FOR UPDATE" : ""}`, [type, Number(id)]);
	return a || null;
};
const decisionsOf = async (q, id) => (await q.query(`SELECT d.*, TRIM(CONCAT_WS(' ', u.last_name, u.first_name)) AS user_name FROM ${T.d} d LEFT JOIN ${T.u} u ON u.id = d.id_user WHERE d.id_approval = ? ORDER BY d.id`, [id]))[0];

/**
 * Перед проведенням документа: якщо для нього є маршрут, потрібне чинне погодження саме цього змісту.
 * Без маршруту — нічого не вимагає. Маршрут, доданий після погодження документа, повторного погодження не вимагає.
 */
async function guard(type, id) {
	await ready();
	const [[any]] = await pool.query(`SELECT 1 AS x FROM ${T.r} WHERE doc_type = ? AND active = 1 LIMIT 1`, [type]);
	const a = await latest(pool, type, id);
	if (!any && !(a && a.status === "pending")) return { required: false };
	const doc = await docOf(type, id);
	if (a && a.status === "approved") {
		if (a.fingerprint === doc.fingerprint) return { required: true, id_approval: Number(a.id) };
		await pool.query(`UPDATE ${T.a} SET status = 'stale', active_key = NULL WHERE id = ? AND status = 'approved'`, [a.id]);
		if (await routeFor(doc)) throw httpErr(409, "approvals.e.changed", null, { code: "approval_required" });
		return { required: false };
	}
	if (a && a.status === "pending") throw httpErr(409, "approvals.e.pending", null, { code: "approval_required" });
	if (!(await routeFor(doc))) return { required: false };
	throw httpErr(409, "approvals.e.required", null, { code: "approval_required" });
}
/** Чи треба подати документ на погодження (є маршрут і немає чинного погодження цього змісту) */
async function needs(type, id) {
	await ready();
	const doc = await docOf(type, id);
	if (!(await routeFor(doc))) return false;
	const a = await latest(pool, type, id);
	return !(a && a.status === "approved" && a.fingerprint === doc.fingerprint);
}
/** Чи підпадає документ під маршрут погодження (незалежно від того, чи його вже погоджено) */
async function routed(type, id) {
	await ready();
	const [[any]] = await pool.query(`SELECT 1 AS x FROM ${T.r} WHERE doc_type = ? AND active = 1 LIMIT 1`, [type]);
	return !!any && !!(await routeFor(await docOf(type, id)));
}
/** Перед зміною або видаленням чернетки: документ на погодженні не змінюють (спершу відкликати) */
async function assertEditable(type, id) {
	await ready();
	const a = await latest(pool, type, id);
	if (a && a.status === "pending") throw httpErr(409, "approvals.e.locked", null, { code: "approval_pending" });
}

/* ═══ Подання і рішення ═══ */
async function submit(req, type, id, comment) {
	await ready();
	const doc = await docOf(type, id);
	assertOrg(req, doc.id_organization);
	if (!doc.ready) throw httpErr(409, "approvals.e.not_draft");
	const route = await routeFor(doc);
	if (!route) throw httpErr(409, "approvals.e.no_route");
	const a = await latest(pool, type, id);
	if (a && a.status === "pending") throw httpErr(409, "approvals.e.pending");
	if (a && a.status === "approved") {
		if (a.fingerprint === doc.fingerprint) throw httpErr(409, "approvals.e.already");
		await pool.query(`UPDATE ${T.a} SET status = 'stale', active_key = NULL WHERE id = ?`, [a.id]);
	}
	const key = `${type}:${doc.id}`;
	let idA;
	try {
		const [r] = await pool.query(
			`INSERT INTO ${T.a} (doc_type, doc_kind, id_doc, active_key, id_organization, id_route, route_name, title, url, amount, currency, fingerprint, steps, step, allow_author, auto_complete, status, comment, id_user, id_author, date_add, date_step)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'pending', ?, ?, ?, NOW(), NOW())`,
			[type, doc.kind || null, doc.id, key, doc.id_organization || null, route.id, route.name, String(doc.title).slice(0, 255), doc.url || null, doc.amount == null ? null : money.D(doc.amount).toFixed(4), doc.currency || null, doc.fingerprint, JSON.stringify(route.steps), route.allow_author ? 1 : 0, route.auto_complete ? 1 : 0, String(comment || "").trim().slice(0, 500) || null, me(req), doc.author || me(req)]
		);
		idA = Number(r.insertId);
	} catch (e) {
		if (e.code === "ER_DUP_ENTRY") throw httpErr(409, "approvals.e.pending");
		throw e;
	}
	notifyStep(idA).catch((e) => logging.error(e));
	return state(req, type, id);
}

async function withdraw(req, type, id) {
	await ready();
	const a = await latest(pool, type, id);
	if (!a || a.status !== "pending") throw httpErr(409, "approvals.e.not_pending");
	if (![Number(a.id_user), Number(a.id_author)].includes(me(req)) && !canManage(req)) throw httpErr(403, "approvals.e.forbidden");
	await pool.query(`UPDATE ${T.a} SET status = 'withdrawn', active_key = NULL, date_done = NOW() WHERE id = ? AND status = 'pending'`, [a.id]);
	await afterReturn(req, a, "");
	return state(req, type, id);
}
async function afterReturn(req, a, comment) {
	const t = types.get(a.doc_type);
	if (t && t.rejected) await t.rejected(Number(a.id_doc), req, comment).catch((e) => logging.error(e));
}

async function userOf(id) {
	const [rows] = await pool.query(`SELECT id_group FROM \`${P}users_to_groups\` WHERE id_user = ?`, [id]);
	return { id: Number(id), groups: rows.map((r) => Number(r.id_group)) };
}
/** Рішення: b { id (погодження), decision approve | reject, comment } */
async function decide(req, b) {
	await ready();
	const user = await userOf(me(req));
	const comment = String(b.comment || "").trim().slice(0, 1000) || null;
	if (b.decision === "reject" && !comment) throw httpErr(400, "approvals.e.reason");
	const [[pre]] = await pool.query(`SELECT doc_type, id_doc FROM ${T.a} WHERE id = ?`, [Number(b.id)]);
	if (!pre) throw httpErr(404, "approvals.e.not_found");
	const doc = await docOf(pre.doc_type, pre.id_doc).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
	const conn = await pool.getConnection();
	let a, next;
	try {
		await conn.beginTransaction();
		[[a]] = await conn.query(`SELECT * FROM ${T.a} WHERE id = ? FOR UPDATE`, [Number(b.id)]);
		if (a.status !== "pending") throw httpErr(409, "approvals.e.not_pending");
		// Документ видалено, проведено в обхід або змінено після подання — погоджувати нічого
		if (!doc || doc.fingerprint !== a.fingerprint) {
			await conn.query(`UPDATE ${T.a} SET status = 'stale', active_key = NULL, date_done = NOW() WHERE id = ?`, [a.id]);
			await conn.commit();
			throw httpErr(409, "approvals.e.changed", null, { committed: true });
		}
		const steps = json(a.steps, []);
		const all = await decisionsOf(conn, a.id);
		const step = Number(a.step);
		const key = engine.keyFor(steps[step], all.filter((d) => Number(d.step) === step), user, a.id_author, !!a.allow_author);
		if (!key) throw httpErr(403, "approvals.e.not_yours");
		const decision = b.decision === "reject" ? "reject" : "approve";
		await conn.query(`INSERT INTO ${T.d} (id_approval, step, approver_key, id_user, decision, comment, date_add) VALUES (?, ?, ?, ?, ?, ?, NOW())`, [a.id, step, key, user.id, decision, comment]);
		next = engine.progress(steps, [...all, { step, approver_key: key, decision, id_user: user.id }]);
		if (next.status === "pending") {
			if (next.step !== step) await conn.query(`UPDATE ${T.a} SET step = ?, date_step = NOW(), reminded = NULL WHERE id = ?`, [next.step, a.id]);
		} else await conn.query(`UPDATE ${T.a} SET status = ?, date_done = NOW(), active_key = ${next.status === "approved" ? "active_key" : "NULL"} WHERE id = ?`, [next.status, a.id]);
		await conn.commit();
	} catch (e) {
		if (!e.committed) await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	const out = { status: next.status, completed: false, complete_error: null };
	if (next.status === "pending") {
		if (next.step !== Number(a.step)) notifyStep(a.id).catch((e) => logging.error(e));
	} else {
		if (next.status === "rejected") await afterReturn(req, a, comment);
		else if (a.auto_complete && types.get(a.doc_type).complete) {
			// Документ погоджено в будь-якому разі; якщо провести не вдалося (немає залишку, закритий період) — причина видна погоджувачу й автору
			try {
				await types.get(a.doc_type).complete(Number(a.id_doc), req);
				out.completed = true;
			} catch (e) {
				if (!e.status) logging.error(e);
				out.complete_error = e.status ? { message: e.message, vars: e.vars || e.params || {} } : { message: "approvals.e.complete", vars: {} };
			}
		}
		notifyResult(a, next.status, comment, out).catch((e) => logging.error(e));
	}
	return out;
}

/* ═══ Перегляд ═══ */
const canManage = (req) => require("../authorization/authorization").hasPermission(req, "approvals", "edit");
const canViewAll = (req) => require("../authorization/authorization").hasPermission(req, "approvals", "view");
const allowed = (req) => (req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null);
function assertOrg(req, idOrg) {
	const a = allowed(req);
	if (a && idOrg && !a.includes(Number(idOrg))) throw httpErr(403, "approvals.e.forbidden");
}

async function namesFor(rows, idLang) {
	const u = new Set();
	const g = new Set();
	for (const r of rows) for (const s of json(r.steps, [])) for (const x of s.approvers) x.user ? u.add(x.user) : g.add(x.group);
	const out = new Map();
	if (u.size) (await pool.query(`SELECT id, TRIM(CONCAT_WS(' ', last_name, first_name)) AS name FROM ${T.u} WHERE id IN (?)`, [[...u]]))[0].forEach((x) => out.set(`u${x.id}`, x.name || `#${x.id}`));
	if (g.size) (await groups(idLang)).forEach((x) => out.set(`g${x.id}`, x.name));
	return out;
}
function view(a, decisions, names, user) {
	const steps = json(a.steps, []);
	const cur = Number(a.step);
	const key = a.status === "pending" ? engine.keyFor(steps[cur], decisions.filter((d) => Number(d.step) === cur), user, a.id_author, !!a.allow_author) : null;
	const due = a.status === "pending" && steps[cur] && steps[cur].days ? new Date(new Date(String(a.date_step).replace(" ", "T")).getTime() + steps[cur].days * 86400000) : null;
	return {
		id: Number(a.id), doc_type: a.doc_type, doc_kind: a.doc_kind, id_doc: Number(a.id_doc), title: a.title, url: a.url, organization: a.organization || null, route: a.route_name,
		amount: a.amount == null ? null : money.D(a.amount).toFixed(2), currency: a.currency, status: a.status, step: cur, comment: a.comment || "",
		author: a.author_name || "", mine: [Number(a.id_user), Number(a.id_author)].includes(user.id), can_decide: !!key, date_add: a.date_add, date_done: a.date_done,
		due: due && !Number.isNaN(due.getTime()) ? due.toISOString().slice(0, 10) : null, overdue: !!(due && due < new Date()),
		steps: steps.map((s, i) => ({
			name: s.name, need: s.need, days: s.days,
			state: a.status === "rejected" && i === cur ? "rejected" : i < cur || a.status === "approved" ? "done" : i === cur && a.status === "pending" ? "current" : "wait",
			approvers: s.approvers.map((x) => {
				const k = engine.keyOf(x);
				const d = decisions.find((y) => Number(y.step) === i && y.approver_key === k);
				return { name: names.get(k) || k, group: !!x.group, decision: d ? d.decision : null, by: d ? d.user_name : null, comment: d ? d.comment : null, date: d ? d.date_add : null };
			}),
		})),
	};
}

/** Стан погодження документа для його картки: { required, can_submit, approval } */
async function state(req, type, id) {
	await ready();
	const doc = await docOf(type, id);
	assertOrg(req, doc.id_organization);
	const route = await routeFor(doc);
	const user = await userOf(me(req));
	const [[a]] = await pool.query(`SELECT a.*, o.name_short AS organization, TRIM(CONCAT_WS(' ', u.last_name, u.first_name)) AS author_name FROM ${T.a} a LEFT JOIN ${T.org} o ON o.id = a.id_organization LEFT JOIN ${T.u} u ON u.id = a.id_user WHERE a.doc_type = ? AND a.id_doc = ? ORDER BY a.id DESC LIMIT 1`, [type, Number(id)]);
	const valid = !!a && a.status === "approved" && a.fingerprint === doc.fingerprint;
	return {
		required: !!route || !!(a && a.status === "pending"), route: route ? route.name : null,
		approved: valid, changed: !!a && a.status === "approved" && !valid && doc.ready,
		can_submit: !!doc.ready && !!route && !valid && !(a && a.status === "pending"),
		can_withdraw: !!a && a.status === "pending" && ([Number(a.id_user), Number(a.id_author)].includes(user.id) || canManage(req)),
		approval: a ? view(a, await decisionsOf(pool, a.id), await namesFor([a], req.user.id_lang), user) : null,
	};
}

/** Список: box mine (чекають мого рішення) | sent (подані мною) | all; f { status, doc_type, page } */
async function list(req, f = {}) {
	await ready();
	const user = await userOf(me(req));
	const where = ["1 = 1"];
	const params = [];
	const box = f.box === "all" && canViewAll(req) ? "all" : f.box === "sent" ? "sent" : "mine";
	if (box === "mine") {
		// Рядки поточного кроку з моїм id або моєю групою; точна перевірка — engine.keyFor
		const parts = ["JSON_CONTAINS(JSON_EXTRACT(a.steps, CONCAT('$[', a.step, '].approvers')), JSON_OBJECT('user', ?))"];
		params.push(user.id);
		for (const g of user.groups) (parts.push("JSON_CONTAINS(JSON_EXTRACT(a.steps, CONCAT('$[', a.step, '].approvers')), JSON_OBJECT('group', ?))"), params.push(g));
		where.push("a.status = 'pending'", `(${parts.join(" OR ")})`, `NOT EXISTS (SELECT 1 FROM ${T.d} d WHERE d.id_approval = a.id AND d.step = a.step AND d.id_user = ?)`, "(a.allow_author = 1 OR a.id_author IS NULL OR a.id_author <> ?)");
		params.push(user.id, user.id);
	} else {
		if (box === "sent") (where.push("(a.id_user = ? OR a.id_author = ?)"), params.push(user.id, user.id));
		else {
			const o = allowed(req);
			if (o) (where.push(`(a.id_organization IS NULL${o.length ? " OR a.id_organization IN (?)" : ""})`), o.length && params.push(o));
		}
		if (["pending", "approved", "rejected", "withdrawn", "stale"].includes(f.status)) (where.push("a.status = ?"), params.push(f.status));
	}
	if (types.has(f.doc_type)) (where.push("a.doc_type = ?"), params.push(f.doc_type));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.a} a WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(
		`SELECT a.*, o.name_short AS organization, TRIM(CONCAT_WS(' ', u.last_name, u.first_name)) AS author_name FROM ${T.a} a LEFT JOIN ${T.org} o ON o.id = a.id_organization LEFT JOIN ${T.u} u ON u.id = a.id_user
		  WHERE ${where.join(" AND ")} ORDER BY ${box === "mine" ? "a.date_step" : "a.id DESC"} LIMIT 50 OFFSET ?`,
		[...params, (page - 1) * 50]
	);
	const names = await namesFor(rows, req.user.id_lang);
	const dec = rows.length ? (await pool.query(`SELECT d.*, TRIM(CONCAT_WS(' ', u.last_name, u.first_name)) AS user_name FROM ${T.d} d LEFT JOIN ${T.u} u ON u.id = d.id_user WHERE d.id_approval IN (?) ORDER BY d.id`, [rows.map((r) => r.id)]))[0] : [];
	return { box, total: Number(n), page, rows: rows.map((r) => view(r, dec.filter((d) => Number(d.id_approval) === Number(r.id)), names, user)).filter((r) => box !== "mine" || r.can_decide) };
}

/* ═══ Сповіщення ═══ */
const tSys = (key, vars) => require("../../config/i18n/i18n").__({ phrase: key, locale: process.env.APP_LOCALE || "uk" }, vars || {});
const send = (audience, key, title, message, url) => require("../notifications").notify({ type: "approvals", channels: ["inapp", "webpush"], audience, key, priority: 5, payload: { title, message: message || "", url, date: new Date().toISOString() } });
async function notifyStep(idA, reminder = "") {
	const [[a]] = await pool.query(`SELECT * FROM ${T.a} WHERE id = ?`, [idA]);
	if (!a || a.status !== "pending") return;
	const s = json(a.steps, [])[a.step];
	const open = engine.openKeys(s, (await decisionsOf(pool, a.id)).filter((d) => Number(d.step) === Number(a.step)));
	for (const k of open) await send(k[0] === "u" ? { user: Number(k.slice(1)) } : { group: Number(k.slice(1)) }, `approval_${a.id}_${a.step}_${k}${reminder}`, tSys(reminder ? "approvals.n.overdue" : "approvals.n.step", { title: a.title }), a.comment, "/approvals/");
}
async function notifyResult(a, status, comment, out) {
	const err = out.complete_error ? tSys(out.complete_error.message, out.complete_error.vars) : "";
	for (const u of new Set([Number(a.id_user), Number(a.id_author)].filter(Boolean))) await send({ user: u }, `approval_done_${a.id}_${u}`, tSys(`approvals.n.${status}`, { title: a.title }), [comment, err].filter(Boolean).join(" · "), a.url || "/approvals/?box=sent");
}
/** Щодня: нагадати про прострочені кроки (раз на день) */
async function daily() {
	await ready();
	const [rows] = await pool.query(`SELECT id, steps, step, date_step FROM ${T.a} WHERE status = 'pending' AND (reminded IS NULL OR reminded < CURDATE())`);
	let n = 0;
	const today = new Date().toISOString().slice(0, 10);
	for (const a of rows) {
		const s = json(a.steps, [])[a.step];
		if (!s || !s.days || Date.now() - new Date(String(a.date_step).replace(" ", "T")).getTime() < s.days * 86400000) continue;
		await notifyStep(a.id, `_${today}`);
		await pool.query(`UPDATE ${T.a} SET reminded = CURDATE() WHERE id = ?`, [a.id]);
		n++;
	}
	return { reminded: n };
}

module.exports = { ready, register, typeOf, typeList, routes, saveRoute, removeRoute, people, groups, guard, needs, routed, assertEditable, submit, withdraw, decide, state, list, daily, canViewAll, fingerprint };
