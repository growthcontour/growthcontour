"use strict";

/**
 * Електронний документообіг (ЕДО): Фінанси → Електронні документи, а також картки замовлень і угод.
 *
 * Ядро не знає жодного сервісу. Сервіс додає модуль: registerProvider(code, {
 *   title, url, help, fields: [{ key, label, secret, required }], pace,
 *   validCode(code)                      — чи правильний код контрагента
 *   check(ctx)                           — перевірити ключ
 *   send(ctx, doc) → info                — doc: { file, title, number, date, amount, currency, kind, owner_code, code, emails, first, their_signs, key }
 *   find(ctx, key) → info | null         — документ за нашим ключем (відповідь на send могла загубитись)
 *   info(ctx, ids, direction) → [info], incoming(ctx, from) → [info]
 *   deliver(ctx, id), remove(ctx, id), reject(ctx, id, text), reason(ctx, id) → текст відмови
 *   attach(ctx, id, p7s)                 — додати готовий відкріплений підпис (base64)
 *   file(ctx, id, "original" | "archive") → { buffer, type }
 *   company(ctx, code) → { name, registered }
 *   cloud: { open(ctx, { key, seconds }) → { session, mobile }, check(ctx, session) → { state: wait | ready | expired, token }, sign(ctx, { token, key, password, id }) }
 * }). info: { id, state, text, title, number, date, amount, currency, kind, code, name, url, finished }.
 * Стани: draft — у сервісі, без контрагента; to_sign — чекає нашого підпису або надсилання; partner — чекає контрагента;
 *   done — підписано всіма; rejected; removed — видалено чи анульовано. Внутрішній: sending — надсилається.
 *
 *   <prefix>edo_connections — підключення (ключі — AES-256-GCM)
 *   <prefix>edo_documents   — документи в сервісі: вихідні (id_document → documents) і вхідні
 *   <prefix>edo_sessions    — сесії хмарного підпису (токен — AES-256-GCM); пароль ключа не зберігається ніде
 * Підписаний усіма документ отримує дату підпису в обліку; архів з підписами зберігається в EDO_DIR (storage/edo).
 * Право finance.edo: view; add — надсилати; edit — підписувати, відхиляти; delete — видаляти із сервісу.
 * Право finance.edo_api — підключення.
 */
const fs = require("fs");
const path = require("path");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const cipher = require("../../helpers/crypto");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const T = { c: `\`${P}edo_connections\``, d: `\`${P}edo_documents\``, s: `\`${P}edo_sessions\``, docs: `\`${P}documents\``, org: `\`${P}organizations\``, u: `\`${P}users\``, cl: `\`${P}clients\``, sup: `\`${P}products_suppliers\`` };
const DIR = path.resolve(process.env.EDO_DIR || path.join(__dirname, "../../storage/edo"));
const STATES = ["sending", "draft", "to_sign", "partner", "done", "rejected", "removed"];
const LIVE = ["sending", "draft", "to_sign", "partner"];
const OPEN = ["draft", "to_sign", "partner"];
const PAGE = "finance.edo";
const PAGE_API = "finance.edo_api";
const PAGES = [
	[PAGE, { en: "Electronic documents", uk: "Електронні документи", de: "Elektronische Dokumente", es: "Documentos electrónicos", fr: "Documents électroniques", it: "Documenti elettronici", pl: "Dokumenty elektroniczne", nl: "Elektronische documenten", pt: "Documentos eletrónicos", ja: "電子文書", ko: "전자 문서", zh: "电子单据" }],
	[PAGE_API, { en: "Electronic documents: connections", uk: "Електронні документи: підключення", de: "Elektronische Dokumente: Anbindungen", es: "Documentos electrónicos: conexiones", fr: "Documents électroniques : connexions", it: "Documenti elettronici: collegamenti", pl: "Dokumenty elektroniczne: połączenia", nl: "Elektronische documenten: koppelingen", pt: "Documentos eletrónicos: ligações", ja: "電子文書: 接続", ko: "전자 문서: 연결", zh: "电子单据：连接" }],
];
/** Документи, для яких підпис контрагента зазвичай не потрібен */
const ONE_SIDE = ["invoice", "quote", "packing"];
const SESSION_SEC = 3600;
const EVERY_MIN = 10;
const SEND_MIN = 3;
const LOST_MIN = 15;
const BUSY_MIN = 10;

const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
const ymd = (v) => (v ? String(v).slice(0, 10) : null);
const today = () => require("../finance/settlements").today();
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const text = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n) || null;
const json = (v, d) => {
	try {
		return v == null ? d : typeof v === "string" ? JSON.parse(v) : v;
	} catch (e) {
		return d;
	}
};
const me = (req) => Number(req.user.userId || req.user.id);
const packError = (e) => JSON.stringify(e.status ? { key: e.message, vars: e.vars || {} } : { key: "edo.e.server", vars: {} }).slice(0, 1000);

/* ═══ Таблиці і права ═══ */
let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await require("./documents").ensureSchema();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.c} (
				id INT UNSIGNED NOT NULL AUTO_INCREMENT,
				id_organization INT UNSIGNED NOT NULL,
				provider VARCHAR(32) NOT NULL COMMENT 'код сервісу з модуля',
				name VARCHAR(128) NOT NULL,
				cred_cipher VARBINARY(4096) NOT NULL,
				cred_iv VARBINARY(16) NOT NULL,
				cred_tag VARBINARY(16) NOT NULL,
				hint VARCHAR(8) NULL COMMENT 'останні символи ключа',
				cloud_key VARCHAR(128) NULL COMMENT 'ID хмарного ключа підпису',
				date_from DATE NOT NULL COMMENT 'вхідні документи — з цієї дати',
				active TINYINT(1) NOT NULL DEFAULT 1,
				last_sync DATETIME NULL,
				next_at DATETIME NULL,
				fails INT UNSIGNED NOT NULL DEFAULT 0,
				last_error VARCHAR(1000) NULL COMMENT 'JSON: ключ локалі і значення',
				busy_until DATETIME NULL COMMENT 'підключення обслуговує інший процес',
				id_user INT UNSIGNED NULL,
				date_add DATETIME NOT NULL,
				date_edit DATETIME NOT NULL,
				PRIMARY KEY (id), KEY idx_org (id_organization)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='ЕДО: підключення сервісів'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.d} (
				id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
				id_connection INT UNSIGNED NOT NULL,
				id_organization INT UNSIGNED NOT NULL,
				direction ENUM('out','in') NOT NULL,
				send_key VARCHAR(64) NULL COMMENT 'наш ключ у сервісі: повторна відправка не створює другий документ',
				remote_id VARCHAR(64) NULL COMMENT 'номер у сервісі',
				id_document BIGINT UNSIGNED NULL COMMENT 'виданий документ системи',
				state VARCHAR(16) NOT NULL COMMENT 'sending, draft, to_sign, partner, done, rejected, removed',
				state_text VARCHAR(255) NULL COMMENT 'стан, як його назвав сервіс',
				kind VARCHAR(32) NULL,
				title VARCHAR(255) NULL,
				number VARCHAR(128) NULL,
				date_doc DATE NULL,
				amount DECIMAL(18,4) NULL,
				currency CHAR(3) NULL,
				party_code VARCHAR(32) NULL,
				party_name VARCHAR(255) NULL,
				party_email VARCHAR(500) NULL,
				id_client INT UNSIGNED NULL,
				id_supplier INT UNSIGNED NULL,
				url VARCHAR(500) NULL,
				reason VARCHAR(1000) NULL COMMENT 'причина відмови або помилка',
				id_bill INT UNSIGNED NULL COMMENT 'рахунок постачальника (Фінанси → Рахунки постачальників)',
				archive VARCHAR(255) NULL COMMENT 'архів з підписами відносно EDO_DIR',
				date_finished DATETIME NULL,
				id_user INT UNSIGNED NULL,
				date_add DATETIME NOT NULL,
				date_edit DATETIME NOT NULL,
				PRIMARY KEY (id), UNIQUE KEY uq_remote (id_connection, remote_id), UNIQUE KEY uq_key (id_connection, send_key), KEY idx_document (id_document), KEY idx_bill (id_bill), KEY idx_state (id_organization, direction, state)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='ЕДО: документи в сервісах'`);
			const [cols] = await pool.query(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [`${P}edo_documents`]);
			if (!cols.some((x) => x.c === "id_bill")) await pool.query(`ALTER TABLE ${T.d} ADD COLUMN id_bill INT UNSIGNED NULL COMMENT 'рахунок постачальника (Фінанси → Рахунки постачальників)' AFTER reason, ADD KEY idx_bill (id_bill)`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.s} (
				id_connection INT UNSIGNED NOT NULL,
				id_user INT UNSIGNED NOT NULL,
				cloud_key VARCHAR(128) NOT NULL,
				session VARCHAR(255) NOT NULL,
				token_cipher VARBINARY(4096) NULL,
				token_iv VARBINARY(16) NULL,
				token_tag VARBINARY(16) NULL,
				date_until DATETIME NOT NULL,
				PRIMARY KEY (id_connection, id_user)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='ЕДО: сесії хмарного підпису'`);
			await ensurePages();
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}
async function ensurePages() {
	const PG = `\`${P}users_permissions_pages\``;
	let made = false;
	for (const [slug, names] of PAGES) {
		let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [slug]);
		if (page) continue;
		const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'finance'`);
		await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 11)`, [slug, parent ? parent.id : null]);
		[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [slug]);
		if (!page) continue;
		const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
		for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, names[l.iso] || names.en]);
		await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
		made = true;
	}
	if (made)
		try {
			require("../authorization/authorization").invalidatePermissions();
		} catch {}
}

/* ═══ Провайдери ═══ */
const PROVIDERS = new Map();
const NEED = ["validCode", "check", "send", "find", "info", "incoming", "deliver", "remove", "reject", "reason", "attach", "file", "company"];
function registerProvider(code, p) {
	if (!/^[a-z][a-z0-9_]{1,23}$/.test(code)) throw new Error(`edo provider: ${code}`);
	for (const k of NEED) if (typeof p[k] !== "function") throw new Error(`edo provider ${code}: ${k}`);
	if (!Array.isArray(p.fields) || !p.fields.length) throw new Error(`edo provider ${code}: fields`);
	if (p.cloud) for (const k of ["open", "check", "sign"]) if (typeof p.cloud[k] !== "function") throw new Error(`edo provider ${code}: cloud.${k}`);
	PROVIDERS.set(code, p);
}
const unregisterProvider = (code) => PROVIDERS.delete(code);
const providers = () => [...PROVIDERS].map(([code, p]) => ({ code, title: p.title, url: p.url || null, help: p.help || null, cloud: !!p.cloud, cloud_help: (p.cloud && p.cloud.help) || null, fields: p.fields.map((f) => ({ key: f.key, label: f.label, secret: !!f.secret, required: !!f.required })) }));
function providerOf(code) {
	const p = PROVIDERS.get(code);
	if (!p) throw httpErr(409, "edo.e.provider");
	return p;
}
const lastCall = new Map();
function ctxOf(c, cred) {
	const p = providerOf(c.provider);
	const key = c.id || 0;
	return {
		cred: cred || credOf(c),
		async pace() {
			const wait = (lastCall.get(key) || 0) + (p.pace || 0) - Date.now();
			lastCall.set(key, Date.now() + Math.max(0, wait));
			if (wait > 0) await new Promise((r) => setTimeout(r, wait));
		},
	};
}
function credOf(c) {
	const s = cipher.decrypt(c.cred_cipher, c.cred_iv, c.cred_tag);
	if (!s) throw Object.assign(httpErr(409, "edo.e.decrypt"), { auth: true });
	return JSON.parse(s);
}

/* ═══ Доступ ═══ */
const allowed = (req) => (req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null);
function assertOrg(req, id) {
	const a = allowed(req);
	if (a && !a.includes(Number(id))) throw httpErr(403, "edo.e.forbidden");
}
async function connection(req, id) {
	const [[c]] = await pool.query(`SELECT * FROM ${T.c} WHERE id = ?`, [Number(id) || 0]);
	if (!c) throw httpErr(404, "edo.e.not_found");
	if (req) assertOrg(req, c.id_organization);
	return c;
}
async function rowOf(req, id) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.d} WHERE id = ?`, [Number(id) || 0]);
	if (!r) throw httpErr(404, "edo.e.not_found");
	assertOrg(req, r.id_organization);
	return { r, c: await connection(null, r.id_connection) };
}

/* ═══ Підключення ═══ */
async function connections(req) {
	await ready();
	const al = allowed(req);
	const [rows] = await pool.query(`SELECT c.*, c.busy_until > NOW() AS busy, o.name_short AS organization FROM ${T.c} c JOIN ${T.org} o ON o.id = c.id_organization${al ? " WHERE c.id_organization IN (?)" : ""} ORDER BY o.name_short, c.name, c.id`, al ? [al.length ? al : [0]] : []);
	return rows.map((c) => {
		const p = PROVIDERS.get(c.provider);
		return { id: Number(c.id), id_organization: Number(c.id_organization), organization: c.organization, provider: c.provider, title: p ? p.title : c.provider, available: !!p, cloud: !!(p && p.cloud), name: c.name, hint: c.hint || "", cloud_key: c.cloud_key || "", date_from: ymd(c.date_from), active: !!c.active, busy: !!Number(c.busy), last_sync: c.last_sync ? String(c.last_sync).slice(0, 16) : null, error: json(c.last_error, null) };
	});
}
async function saveConnection(req, b) {
	await ready();
	const old = Number(b.id) ? await connection(req, b.id) : null;
	const code = old ? old.provider : String(b.provider || "");
	const p = providerOf(code);
	const idOrg = old ? Number(old.id_organization) : Number(b.id_organization) || 0;
	assertOrg(req, idOrg);
	const [[org]] = await pool.query(`SELECT id FROM ${T.org} WHERE id = ?`, [idOrg]);
	if (!org) throw httpErr(400, "edo.e.organization");
	const day = today();
	if (!isDate(b.date_from) || b.date_from > day || b.date_from < addDays(day, -366)) throw httpErr(400, "edo.e.date_from");
	let prev = {};
	if (old)
		try {
			prev = credOf(old);
		} catch (e) {
			prev = {};
		}
	const input = b.cred && typeof b.cred === "object" ? b.cred : {};
	const cred = {};
	for (const f of p.fields) {
		cred[f.key] = String(input[f.key] || "").trim().slice(0, 2000) || prev[f.key] || "";
		if (f.required && !cred[f.key]) throw httpErr(400, "edo.e.required", { field: { key: f.label } });
	}
	const row = { name: text(b.name, 128) || p.title, cloud_key: text(b.cloud_key, 128), date_from: b.date_from, active: b.active === false ? 0 : 1 };
	if (!old || JSON.stringify(cred) !== JSON.stringify(prev)) {
		await p.check(ctxOf(old || { provider: code }, cred));
		const secret = p.fields.find((f) => f.secret) || p.fields[0];
		const enc = cipher.encrypt(JSON.stringify(cred));
		Object.assign(row, { cred_cipher: enc.cipher, cred_iv: enc.iv, cred_tag: enc.tag, hint: cred[secret.key].length > 8 ? cipher.last4(cred[secret.key]) : null });
	}
	if (old) {
		// Раніша дата початку — перечитати вхідні від неї
		await pool.query(`UPDATE ${T.c} SET ?, next_at = NULL, fails = 0, last_error = NULL${b.date_from < ymd(old.date_from) ? ", last_sync = NULL" : ""}, date_edit = NOW() WHERE id = ?`, [row, old.id]);
		return { id: Number(old.id) };
	}
	const [r] = await pool.query(`INSERT INTO ${T.c} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...row, id_organization: idOrg, provider: code, id_user: me(req) }]);
	return { id: Number(r.insertId) };
}
/** Підключення з документами не видаляється, щоб архів лишався доступним: його можна вимкнути */
async function removeConnection(req, id) {
	await ready();
	const c = await connection(req, id);
	const [[n]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.d} WHERE id_connection = ?`, [c.id]);
	if (Number(n.n)) throw httpErr(409, "edo.e.has_documents", { n: Number(n.n) });
	await pool.query(`DELETE FROM ${T.s} WHERE id_connection = ?`, [c.id]);
	await pool.query(`DELETE FROM ${T.c} WHERE id = ?`, [c.id]);
	return { id: Number(c.id) };
}

/* ═══ Документи системи (controllers/documents/documents.js) ═══ */
/** Стан ЕДО для списку документів: Map id_document → { state, text, url }; останній запис */
async function stateOf(ids) {
	const out = new Map();
	if (!ids.length) return out;
	await ready();
	const [rows] = await pool.query(`SELECT id_document, state, state_text, url, reason FROM ${T.d} WHERE id_document IN (?) ORDER BY id`, [ids]);
	for (const r of rows) out.set(Number(r.id_document), { state: r.state, text: r.state_text || "", url: r.url || "", reason: r.reason || "" });
	return out;
}
async function enabled() {
	if (!PROVIDERS.size) return false;
	await ready();
	const [[n]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.c} WHERE active = 1 AND provider IN (?)`, [[...PROVIDERS.keys()]]);
	return Number(n.n) > 0;
}
/** Документ, що зараз у сервісі, не анулюють і не виправляють: контрагент міг би підписати застарілу версію */
async function assertFree(idDoc) {
	await ready();
	const [[r]] = await pool.query(`SELECT id FROM ${T.d} WHERE id_document = ? AND state IN (?) LIMIT 1`, [idDoc, LIVE]);
	if (r) throw httpErr(409, "documents.e.in_edo");
}

/** Код і email покупця: зі знімка документа, інакше з картки клієнта замовлення чи угоди */
async function buyerOf(d) {
	const buyer = (json(d.data, {}) || {}).buyer || {};
	const table = d.entity === "deal" ? "deals" : "orders";
	const [[x]] = await pool.query(`SELECT * FROM \`${P}${table}\` WHERE id = ?`, [d.id_entity]);
	const ids = x ? [x.id_client_org, x.id_client].map(Number).filter(Boolean) : [];
	let code = text(buyer.code, 32) || "";
	let email = text(buyer.email, 255) || "";
	for (const id of ids) {
		if (!code) {
			const [[i]] = await pool.query(`SELECT i.value_normalized AS v FROM \`${P}clients_identifiers\` i JOIN \`${P}clients_identifier_types\` t ON t.id = i.id_identifier_type WHERE i.id_client = ? ORDER BY t.sort, i.id LIMIT 1`, [id]);
			if (i) code = i.v;
		}
		if (!email) {
			const [[m]] = await pool.query(`SELECT cp.value FROM \`${P}clients_contact_points\` cp JOIN \`${P}clients_contact_types\` ct ON ct.id = cp.id_contact_type WHERE cp.id_client = ? AND ct.code = 'email' ORDER BY cp.is_primary DESC, cp.id LIMIT 1`, [id]);
			if (m) email = m.value;
		}
	}
	return { code, email, name: buyer.name || "", id_client: ids[0] || null };
}
async function docFor(req, entity, idEntity, idDoc) {
	await ready();
	const documents = require("./documents");
	const d = await documents.loadFor(entity, idEntity, idDoc);
	if (d.status !== "issued") throw httpErr(409, "documents.e.not_latest");
	const s = (await require("./sign").stateOf([Number(d.id)])).get(Number(d.id));
	if (d.date_signed || (s && s.status === "signed")) throw httpErr(409, "edo.e.signed");
	assertOrg(req, d.id_organization);
	return d;
}
async function form(req, entity, idEntity, idDoc) {
	const d = await docFor(req, entity, idEntity, idDoc);
	const b = await buyerOf(d);
	const list = (await connections(req)).filter((c) => c.active && c.available && c.id_organization === Number(d.id_organization));
	if (!list.length) throw httpErr(409, "edo.e.no_connection");
	return { number: d.number, code: b.code, email: b.email, name: b.name, their_sign: !ONE_SIDE.includes(d.type), connections: list.map((c) => ({ id: c.id, name: c.name })) };
}
async function company(req, b) {
	await ready();
	const c = await connection(req, b.id_connection);
	const p = providerOf(c.provider);
	const code = String(b.code || "").replace(/\s/g, "");
	if (!p.validCode(code)) throw httpErr(400, "edo.e.code");
	return p.company(ctxOf(c), code);
}

async function send(req, entity, idEntity, idDoc, b) {
	const d = await docFor(req, entity, idEntity, idDoc);
	const c = await connection(req, b.id_connection);
	if (!c.active || Number(c.id_organization) !== Number(d.id_organization)) throw httpErr(409, "edo.e.no_connection");
	const p = providerOf(c.provider);
	const code = String(b.code || "").replace(/\s/g, "");
	if (!p.validCode(code)) throw httpErr(400, "edo.e.code");
	const emails = [...new Set(String(b.email || "").split(/[,;\s]+/).filter(Boolean))].slice(0, 10);
	if (!emails.length || emails.some((x) => !/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(x))) throw httpErr(400, "edo.e.email");
	const org = await require("../organizations/organizations").seller(d.id_organization, { currency: d.currency });
	if (!p.validCode(String(org.code || ""))) throw httpErr(409, "edo.e.owner_code");
	const documents = require("./documents");
	const file = fs.readFileSync(await documents.ensurePdf(d.id));
	const ctx = ctxOf(c);
	const buyer = await buyerOf(d);
	const first = b.first === "recipient" && b.their_sign !== false ? "recipient" : "owner";

	// Запис до запиту: другий клік або інший процес той самий документ не надішле; незавершений запис — продовжити з тим самим ключем
	const conn = await pool.getConnection();
	let row;
	try {
		await conn.beginTransaction();
		await conn.query(`SELECT id FROM ${T.docs} WHERE id = ? FOR UPDATE`, [d.id]);
		const [have] = await conn.query(`SELECT *, date_edit > DATE_SUB(NOW(), INTERVAL ${SEND_MIN} MINUTE) AS fresh FROM ${T.d} WHERE id_document = ? ORDER BY id`, [d.id]);
		const live = have.find((x) => LIVE.includes(x.state));
		if (live && (live.state !== "sending" || (Number(live.fresh) && !live.reason))) throw httpErr(409, live.state === "sending" ? "edo.e.sending" : "edo.e.already");
		if (live && Number(live.id_connection) !== Number(c.id)) throw httpErr(409, "edo.e.sending_other");
		const set = { party_code: code, party_name: text(buyer.name, 255), party_email: emails.join(", ").slice(0, 500), id_client: buyer.id_client, reason: null, id_user: me(req) };
		if (live) {
			await conn.query(`UPDATE ${T.d} SET ?, date_edit = NOW() WHERE id = ?`, [set, live.id]);
			row = { id: Number(live.id), key: live.send_key, retry: true };
		} else {
			const key = `gc-${d.id}-${have.length + 1}`;
			const title = documents.fileName(d).replace(/\.pdf$/, "");
			const [r] = await conn.query(`INSERT INTO ${T.d} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...set, id_connection: c.id, id_organization: d.id_organization, direction: "out", send_key: key, id_document: d.id, state: "sending", kind: d.type, title: text(title, 255), number: d.number, date_doc: ymd(d.date_doc), amount: d.total, currency: d.currency }]);
			row = { id: Number(r.insertId), key, retry: false };
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	try {
		let x = row.retry ? await p.find(ctx, row.key) : null;
		if (!x) x = await p.send(ctx, { file, title: documents.fileName(d).replace(/\.pdf$/, ""), number: d.number, date: ymd(d.date_doc), amount: String(d.total), currency: d.currency, kind: d.type, owner_code: org.code, code, emails, first, their_signs: b.their_sign === false ? 0 : 1, key: row.key });
		// Спершу підписує контрагент — документ іде до нього одразу
		if (first === "recipient" && x.state === "to_sign") {
			await p.deliver(ctx, x.id);
			x = (await p.info(ctx, [x.id], "out"))[0] || x;
		}
		await apply({ id: row.id, id_document: d.id, direction: "out", state: "sending", id_connection: c.id }, x, c, ctx);
	} catch (e) {
		if (!e.status) logging.error("[edo] send", d.id, e);
		// Відмова сервісу — документа там немає. Загублена відповідь — запис лишається: повтор спершу шукає документ за ключем
		if (e.status && !e.uncertain) {
			await pool.query(`DELETE FROM ${T.d} WHERE id = ? AND remote_id IS NULL`, [row.id]);
			throw e;
		}
		await pool.query(`UPDATE ${T.d} SET reason = ?, date_edit = NOW() WHERE id = ?`, [text((e.vars && e.vars.msg) || e.message, 1000), row.id]);
		throw httpErr(502, "edo.e.lost");
	}
	await documents.ENTITIES[entity].log(pool, idEntity, me(req), "document_edo", { id_document: d.id, type: d.type, number: d.number, service: p.title }, "manual").catch((e) => logging.error(e));
	return { id: row.id, service: p.title };
}

/* ═══ Синхронізація ═══ */
/** Записати стан із сервісу і виконати наслідки зміни */
async function apply(r, x, c, ctx) {
	const set = { remote_id: String(x.id), state: STATES.includes(x.state) ? x.state : "partner", state_text: text(x.text, 255), url: /^https:\/\//.test(x.url || "") ? String(x.url).slice(0, 500) : null };
	if (r.direction === "in") Object.assign(set, { title: text(x.title, 255), number: text(x.number, 128), date_doc: isDate(x.date) ? x.date : null, amount: x.amount == null ? null : x.amount, currency: x.currency || null });
	const changed = r.state !== set.state;
	if (changed && set.state === "rejected") set.reason = text(await ctx_reason(c, ctx, x.id), 1000);
	if (["done", "rejected"].includes(set.state)) set.date_finished = x.finished || null;
	const [u] = await pool.query(`UPDATE ${T.d} SET ?, date_edit = NOW() WHERE id = ? AND state = ?`, [set, r.id, r.state]);
	if (!changed || !u.affectedRows) return false;
	if (set.state === "done") await done(r, x, c, ctx);
	if (r.direction === "out" && ["done", "rejected"].includes(set.state)) await tell(r.id, set.state, set.reason).catch((e) => logging.error(e));
	return true;
}
const ctx_reason = (c, ctx, id) => providerOf(c.provider).reason(ctx, id).catch((e) => (logging.error("[edo] reason", e.message), null));

async function done(r, x, c, ctx) {
	if (r.id_document) {
		const documents = require("./documents");
		const [[d]] = await pool.query(`SELECT id, entity, id_entity, type, number, date_signed FROM ${T.docs} WHERE id = ?`, [r.id_document]);
		if (d && !d.date_signed) {
			await pool.query(`UPDATE ${T.docs} SET date_signed = ?, date_edit = NOW() WHERE id = ? AND date_signed IS NULL`, [ymd(x.finished) || today(), d.id]);
			await documents.superseded(d.id);
			const e = documents.ENTITIES[d.entity];
			if (e) await e.log(pool, d.id_entity, null, "document_signed", { id_document: d.id, type: d.type, number: d.number, signer: providerOf(c.provider).title }, "client").catch((er) => logging.error(er));
			if (d.entity === "deal") require("../automation/engine").emit("deals", "document_signed", d.id_entity, { doc_type: d.type });
		}
	}
	// Архів з підписами — у себе: він потрібен і після закінчення тарифу сервісу
	await archive(r.id, x.id, c, ctx).catch((e) => logging.error("[edo] archive", r.id, e.message));
}
async function archive(id, remote, c, ctx) {
	const f = await providerOf(c.provider).file(ctx, remote, "archive");
	const sub = today().slice(0, 7);
	fs.mkdirSync(path.join(DIR, sub), { recursive: true, mode: 0o750 });
	const rel = path.join(sub, `${Number(id)}.zip`);
	fs.writeFileSync(path.join(DIR, rel), f.buffer, { mode: 0o640 });
	await pool.query(`UPDATE ${T.d} SET archive = ? WHERE id = ?`, [rel, id]);
	return f.buffer;
}
/** Сповіщення: відправнику — підписано чи відхилено; власнику підключення — нові вхідні */
async function notify(user, key, title, message, url) {
	if (!user) return;
	await require("../notifications/index").notify({ type: "documents.edo", audience: { user: Number(user) }, channels: ["inapp", "webpush"], key, payload: { title, message: message || "", url, at: new Date().toISOString() } });
}
const tr = (phrase, vars) => require("../../config/i18n/i18n").__({ phrase, locale: process.env.APP_LOCALE || "uk" }, vars || {});
async function tell(id, state, reason) {
	const [[r]] = await pool.query(`SELECT id_user, title, number FROM ${T.d} WHERE id = ?`, [id]);
	if (r) await notify(r.id_user, `edo_${state}_${id}`, tr(`edo.n_${state}`, { number: r.title || r.number || "" }), reason, `/finance/edo/?tab=out&q=${encodeURIComponent(r.number || "")}`);
}

async function partyOf(code) {
	const v = String(code || "").replace(/[\s-]/g, "").toUpperCase();
	if (v.length < 5) return {};
	const [cl] = await pool.query(`SELECT DISTINCT i.id_client FROM \`${P}clients_identifiers\` i JOIN ${T.cl} c ON c.id = i.id_client WHERE i.value_normalized = ? AND c.deleted_at IS NULL LIMIT 2`, [v]);
	const [sp] = await pool.query(`SELECT id FROM ${T.sup} WHERE REPLACE(REPLACE(UPPER(tax_number), ' ', ''), '-', '') = ? AND deleted_at IS NULL LIMIT 2`, [v]);
	return { id_client: cl.length === 1 ? Number(cl[0].id_client) : null, id_supplier: sp.length === 1 ? Number(sp[0].id) : null };
}

async function refresh(c, ctx, rows) {
	const p = providerOf(c.provider);
	let n = 0;
	for (const direction of ["out", "in"]) {
		const list = rows.filter((r) => r.direction === direction && r.remote_id);
		for (let i = 0; i < list.length; i += 50) {
			const part = list.slice(i, i + 50);
			const got = new Map((await p.info(ctx, part.map((r) => r.remote_id), direction)).map((x) => [String(x.id), x]));
			// Сервіс більше не показує документ — його видалили там
			for (const r of part) if (await apply(r, got.get(String(r.remote_id)) || { id: r.remote_id, state: "removed", text: "", url: null, title: r.title, number: r.number, date: ymd(r.date_doc), amount: r.amount, currency: r.currency }, c, ctx)) n++;
		}
	}
	return n;
}
async function discover(c, ctx) {
	const start = ymd(c.date_from);
	const from = c.last_sync && addDays(ymd(c.last_sync), -3) > start ? addDays(ymd(c.last_sync), -3) : start;
	const list = await providerOf(c.provider).incoming(ctx, from);
	let added = 0;
	for (const x of list) {
		const [[have]] = await pool.query(`SELECT id FROM ${T.d} WHERE id_connection = ? AND remote_id = ?`, [c.id, String(x.id)]);
		if (have) continue;
		const party = await partyOf(x.code);
		const [r] = await pool.query(`INSERT IGNORE INTO ${T.d} SET ?, date_add = NOW(), date_edit = NOW()`, [{
			id_connection: c.id, id_organization: c.id_organization, direction: "in", remote_id: String(x.id), state: STATES.includes(x.state) ? x.state : "partner", state_text: text(x.text, 255), kind: x.kind || null, title: text(x.title, 255), number: text(x.number, 128), date_doc: isDate(x.date) ? x.date : null,
			amount: x.amount == null ? null : x.amount, currency: x.currency || null, party_code: text(x.code, 32), party_name: text(x.name, 255), ...party, url: /^https:\/\//.test(x.url || "") ? String(x.url).slice(0, 500) : null, date_finished: x.finished || null,
		}]);
		if (!r.affectedRows) continue;
		added++;
	}
	if (added && c.last_sync) await notify(c.id_user, `edo_in_${c.id}_${Date.now()}`, tr("edo.n_incoming", { n: added }), c.name, "/finance/edo/?tab=in&state=to_sign").catch((e) => logging.error(e));
	return added;
}
/** Одне підключення. null — його вже обслуговує інший процес */
async function run(id) {
	await ready();
	const [u] = await pool.query(`UPDATE ${T.c} SET busy_until = DATE_ADD(NOW(), INTERVAL ${BUSY_MIN} MINUTE) WHERE id = ? AND (busy_until IS NULL OR busy_until < NOW())`, [id]);
	if (u.affectedRows !== 1) return null;
	const out = { changed: 0, added: 0, error: null };
	try {
		const c = await connection(null, id);
		if (!c.active || !PROVIDERS.has(c.provider)) return out;
		try {
			const ctx = ctxOf(c);
			const [rows] = await pool.query(`SELECT * FROM ${T.d} WHERE id_connection = ? AND state IN (?) AND remote_id IS NOT NULL ORDER BY id DESC LIMIT 2000`, [id, OPEN]);
			out.changed = await refresh(c, ctx, rows);
			out.added = await discover(c, ctx);
			// Відповідь на надсилання загубилась: документ або знаходиться за нашим ключем, або його в сервісі немає
			const [lost] = await pool.query(`SELECT * FROM ${T.d} WHERE id_connection = ? AND state = 'sending' AND date_edit < DATE_SUB(NOW(), INTERVAL ${LOST_MIN} MINUTE) LIMIT 50`, [id]);
			for (const r of lost) {
				const x = await providerOf(c.provider).find(ctx, r.send_key);
				if (x) await apply(r, x, c, ctx);
				else await pool.query(`DELETE FROM ${T.d} WHERE id = ? AND state = 'sending' AND date_edit = ?`, [r.id, r.date_edit]);
			}
			// Архіви, які не вдалося забрати одразу
			const [miss] = await pool.query(`SELECT id, remote_id FROM ${T.d} WHERE id_connection = ? AND state = 'done' AND archive IS NULL ORDER BY id DESC LIMIT 20`, [id]);
			for (const m of miss) await archive(m.id, m.remote_id, c, ctx).catch((e) => logging.error("[edo] archive", m.id, e.message));
			await pool.query(`UPDATE ${T.c} SET last_sync = NOW(), next_at = DATE_ADD(NOW(), INTERVAL ${EVERY_MIN} MINUTE), fails = 0, last_error = NULL WHERE id = ?`, [id]);
		} catch (e) {
			if (!e.status) logging.error("[edo]", id, e);
			out.error = json(packError(e), null);
			const fails = Number(c.fails) + 1;
			await pool.query(`UPDATE ${T.c} SET next_at = DATE_ADD(NOW(), INTERVAL ? MINUTE), fails = ?, last_error = ? WHERE id = ?`, [e.auth ? 1440 : Math.min(1440, EVERY_MIN * 2 ** Math.min(8, fails - 1)), fails, packError(e), id]);
		}
	} finally {
		await pool.query(`UPDATE ${T.c} SET busy_until = NULL WHERE id = ?`, [id]).catch((e) => logging.error(e));
	}
	return out;
}
async function tick() {
	await ready();
	if (!PROVIDERS.size) return;
	const [rows] = await pool.query(`SELECT id FROM ${T.c} WHERE active = 1 AND provider IN (?) AND (busy_until IS NULL OR busy_until < NOW()) AND (next_at IS NULL OR next_at <= NOW()) LIMIT 50`, [[...PROVIDERS.keys()]]);
	await Promise.all(rows.map((r) => run(Number(r.id)).catch((e) => logging.error("[edo]", r.id, e))));
}
async function syncNow(req) {
	const list = (await connections(req)).filter((c) => c.active && c.available);
	if (!list.length) throw httpErr(409, "edo.e.no_connection");
	const res = (await Promise.all(list.map((c) => run(c.id)))).filter(Boolean);
	const bad = res.find((r) => r.error);
	if (bad) throw httpErr(502, bad.error.key, bad.error.vars);
	return { changed: res.reduce((a, r) => a + r.changed, 0), added: res.reduce((a, r) => a + r.added, 0) };
}

/* ═══ Список і файли ═══ */
async function list(req, f = {}) {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	const add = (sql, ...p) => (where.push(sql), params.push(...p));
	const al = allowed(req);
	if (al) add("d.id_organization IN (?)", al.length ? al : [0]);
	add("d.direction = ?", f.direction === "in" ? "in" : "out");
	if (STATES.includes(f.state)) add("d.state = ?", f.state);
	if (Number(f.id_organization)) add("d.id_organization = ?", Number(f.id_organization));
	if (isDate(f.from)) add("d.date_doc >= ?", f.from);
	if (isDate(f.to)) add("d.date_doc <= ?", f.to);
	const q = String(f.q || "").trim().slice(0, 64);
	if (q) {
		const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
		add("(d.number LIKE ? OR d.title LIKE ? OR d.party_name LIKE ? OR d.party_code LIKE ?)", like, like, like, like);
	}
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const w = where.join(" AND ");
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.d} d WHERE ${w}`, params);
	const [rows] = await pool.query(
		`SELECT d.*, o.name_short AS organization, c.name AS connection, c.provider, s.name AS supplier, k.display_name AS client, x.entity, x.id_entity FROM ${T.d} d JOIN ${T.c} c ON c.id = d.id_connection JOIN ${T.org} o ON o.id = d.id_organization
		   LEFT JOIN ${T.sup} s ON s.id = d.id_supplier LEFT JOIN ${T.cl} k ON k.id = d.id_client LEFT JOIN ${T.docs} x ON x.id = d.id_document WHERE ${w} ORDER BY d.id DESC LIMIT 100 OFFSET ?`,
		[...params, (page - 1) * 100]
	);
	return {
		total: Number(n), page,
		rows: rows.map((r) => ({
			id: Number(r.id), id_connection: Number(r.id_connection), organization: r.organization, state: r.state, state_text: r.state_text || "", title: r.title || "", number: r.number || "", date_doc: ymd(r.date_doc), amount: r.amount == null ? null : Number(r.amount).toFixed(2), currency: r.currency || "", party_code: r.party_code || "", id_bill: r.id_bill ? Number(r.id_bill) : null, party_name: r.party_name || r.supplier || r.client || "",
			id_client: r.id_client ? Number(r.id_client) : null, id_supplier: r.id_supplier ? Number(r.id_supplier) : null, url: r.url, reason: r.reason || "", archive: !!r.archive || r.state === "done", source: r.entity ? `/${r.entity === "deal" ? "deals" : "orders"}/${r.id_entity}/` : null, date_finished: r.date_finished ? String(r.date_finished).slice(0, 16) : null, remote: !!r.remote_id,
		})),
	};
}
async function file(req, id, kind) {
	await ready();
	const { r, c } = await rowOf(req, id);
	const name = String(r.title || r.number || r.id).replace(/[\\/:*?"<>|\r\n]+/g, "_").slice(0, 100);
	if (kind === "archive") {
		const full = r.archive ? path.join(DIR, r.archive) : null;
		if (full && full.startsWith(DIR + path.sep) && fs.existsSync(full)) return { name: `${name}.zip`, type: "application/zip", buffer: fs.readFileSync(full) };
	}
	if (!r.remote_id) throw httpErr(404, "edo.e.not_found");
	const ctx = ctxOf(c);
	if (kind === "archive") return { name: `${name}.zip`, type: "application/zip", buffer: r.state === "done" ? await archive(r.id, r.remote_id, c, ctx) : (await providerOf(c.provider).file(ctx, r.remote_id, "archive")).buffer };
	const f = await providerOf(c.provider).file(ctx, r.remote_id, "original");
	return { name: `${name}${f.ext || ".pdf"}`, type: f.type || "application/octet-stream", buffer: f.buffer };
}

/* ═══ Дії ═══ */
async function update(r, c, ctx) {
	const [x] = await providerOf(c.provider).info(ctx, [r.remote_id], r.direction);
	if (x) await apply(r, x, c, ctx);
	return x ? x.state : r.state;
}
async function reject(req, id, reason) {
	const { r, c } = await rowOf(req, id);
	const why = text(reason, 1000);
	if (!why) throw httpErr(400, "edo.e.reason");
	if (r.direction !== "in" || r.state !== "to_sign") throw httpErr(409, "edo.e.state");
	const ctx = ctxOf(c);
	await providerOf(c.provider).reject(ctx, r.remote_id, why);
	await update(r, c, ctx);
	return { id: Number(r.id) };
}
async function remove(req, id) {
	const { r, c } = await rowOf(req, id);
	if (r.direction !== "out" || !OPEN.concat("rejected").includes(r.state)) throw httpErr(409, "edo.e.state");
	await providerOf(c.provider).remove(ctxOf(c), r.remote_id);
	await pool.query(`UPDATE ${T.d} SET state = 'removed', date_edit = NOW() WHERE id = ?`, [r.id]);
	return { id: Number(r.id) };
}
async function deliver(req, id) {
	const { r, c } = await rowOf(req, id);
	if (r.direction !== "out" || r.state !== "to_sign") throw httpErr(409, "edo.e.state");
	const ctx = ctxOf(c);
	await providerOf(c.provider).deliver(ctx, r.remote_id);
	return { id: Number(r.id), state: await update(r, c, ctx) };
}
/** Після підпису документ надсилається. Помилка надсилання важлива, лише якщо документ і далі чекає на нас */
async function afterSign(r, c, ctx) {
	let err = null;
	await providerOf(c.provider).deliver(ctx, r.remote_id).catch((e) => (err = e));
	const state = await update(r, c, ctx);
	if (err && state === "to_sign") throw err;
	return state;
}
async function attach(req, id, p7s) {
	const { r, c } = await rowOf(req, id);
	if (r.state !== "to_sign") throw httpErr(409, "edo.e.state");
	const buf = Buffer.from(String(p7s || ""), "base64");
	// Контейнер підпису — структура ASN.1: починається з SEQUENCE. Файл ключа сюди не приймається
	if (buf.length < 200 || buf[0] !== 0x30 || !buf.includes(Buffer.from("06092a864886f70d010702", "hex"))) throw httpErr(400, "edo.e.p7s");
	const ctx = ctxOf(c);
	await providerOf(c.provider).attach(ctx, r.remote_id, buf.toString("base64"));
	return { id: Number(r.id), state: await afterSign(r, c, ctx) };
}

/* ═══ Хмарний підпис ═══ */
async function cloudOf(req, id) {
	await ready();
	const c = await connection(req, id);
	const p = providerOf(c.provider);
	if (!c.active || !p.cloud) throw httpErr(409, "edo.e.no_cloud");
	return { c, p };
}
const sessionOf = async (c, idUser) => (await pool.query(`SELECT * FROM ${T.s} WHERE id_connection = ? AND id_user = ? AND date_until > NOW()`, [c.id, idUser]))[0][0] || null;
/** Є чинна сесія — нової не треба; інакше власник ключа підтверджує запит у застосунку */
async function cloudOpen(req, b) {
	const { c, p } = await cloudOf(req, b.id_connection);
	const key = text(b.key, 128) || c.cloud_key;
	if (!key) throw httpErr(400, "edo.e.cloud_key");
	const have = await sessionOf(c, me(req));
	if (have && have.token_cipher && have.cloud_key === key) return { ready: true };
	const x = await p.cloud.open(ctxOf(c), { key, seconds: SESSION_SEC });
	await pool.query(`DELETE FROM ${T.s} WHERE id_connection = ? AND id_user = ?`, [c.id, me(req)]);
	await pool.query(`INSERT INTO ${T.s} (id_connection, id_user, cloud_key, session, date_until) VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ${SESSION_SEC - 60} SECOND))`, [c.id, me(req), key, x.session]);
	return { ready: false, mobile: !!x.mobile };
}
async function cloudCheck(req, b) {
	const { c, p } = await cloudOf(req, b.id_connection);
	const s = await sessionOf(c, me(req));
	if (!s) throw httpErr(409, "edo.e.session");
	if (s.token_cipher) return { ready: true };
	const x = await p.cloud.check(ctxOf(c), s.session);
	if (x.state === "wait") return { ready: false };
	if (x.state !== "ready" || !x.token) {
		await pool.query(`DELETE FROM ${T.s} WHERE id_connection = ? AND id_user = ?`, [c.id, me(req)]);
		throw httpErr(409, "edo.e.session");
	}
	const e = cipher.encrypt(x.token);
	await pool.query(`UPDATE ${T.s} SET token_cipher = ?, token_iv = ?, token_tag = ? WHERE id_connection = ? AND id_user = ?`, [e.cipher, e.iv, e.tag, c.id, me(req)]);
	return { ready: true };
}
/** Підписати документи одного підключення. Пароль ключа лише передається сервісу */
async function cloudSign(req, b, say) {
	const { c, p } = await cloudOf(req, b.id_connection);
	const s = await sessionOf(c, me(req));
	const token = s && cipher.decrypt(s.token_cipher, s.token_iv, s.token_tag);
	if (!token) throw httpErr(409, "edo.e.session");
	const password = String(b.password || "");
	if (!password) throw httpErr(400, "edo.e.password");
	const out = { done: 0, errors: [] };
	const ctx = ctxOf(c);
	for (const id of [...new Set(b.ids.map(Number))]) {
		let r = null;
		try {
			r = (await rowOf(req, id)).r;
			if (Number(r.id_connection) !== Number(c.id) || r.state !== "to_sign") throw httpErr(409, "edo.e.state");
			await p.cloud.sign(ctx, { token, key: s.cloud_key, password, id: r.remote_id });
			await afterSign(r, c, ctx);
			out.done++;
		} catch (e) {
			if (!e.status) logging.error("[edo] sign", id, e);
			out.errors.push({ id, title: r ? r.title || r.number : String(id), message: say(e) });
			// Неправильний пароль чи закрита сесія: наступні спроби лише заблокують ключ
			if (!e.status || e.stop || e.auth) break;
		}
	}
	return out;
}

/* ═══ Рахунки постачальників (controllers/purchasing/bills.js) ═══ */
/** Вхідний документ як основа рахунку */
async function billSource(req, id) {
	await ready();
	const { r } = await rowOf(req, id);
	if (r.direction !== "in" || ["rejected", "removed"].includes(r.state)) throw httpErr(409, "edo.e.state");
	return { id: Number(r.id), id_bill: r.id_bill ? Number(r.id_bill) : null, id_organization: Number(r.id_organization), id_supplier: r.id_supplier ? Number(r.id_supplier) : null, number: r.number || "", date: ymd(r.date_doc), amount: r.amount, currency: r.currency, title: r.title || "", code: r.party_code || "", name: r.party_name || "" };
}
/** Один документ — один рахунок; постачальник, вибраний у рахунку, запам'ятовується */
const linkBill = (id, idBill, idSupplier) => pool.query(`UPDATE ${T.d} SET id_bill = ?, id_supplier = COALESCE(id_supplier, ?), date_edit = NOW() WHERE id = ? AND direction = 'in'`, [idBill, idSupplier, id]);
async function unlinkBill(idBill) {
	await ready();
	await pool.query(`UPDATE ${T.d} SET id_bill = NULL WHERE id_bill = ?`, [idBill]);
}
async function ofBill(idBill) {
	await ready();
	const [rows] = await pool.query(`SELECT id, title, number, state FROM ${T.d} WHERE id_bill = ? ORDER BY id`, [idBill]);
	return rows.map((r) => ({ id: Number(r.id), title: r.title || r.number || String(r.id), state: r.state }));
}

/** Робочий стіл: чекають нашого підпису; підключення, що не працює */
async function attention(ids) {
	if (!ids.length) return [];
	await ready();
	const [a] = await pool.query(`SELECT id_organization, direction, COUNT(*) AS n FROM ${T.d} WHERE state = 'to_sign' AND id_organization IN (?) GROUP BY id_organization, direction`, [ids]);
	const [b] = await pool.query(`SELECT id_organization, COUNT(*) AS n FROM ${T.c} WHERE active = 1 AND fails >= 3 AND id_organization IN (?) GROUP BY id_organization`, [ids]);
	return [...a.map((r) => ({ code: r.direction === "in" ? "edo_in" : "edo_out", id_organization: Number(r.id_organization), n: Number(r.n) })), ...b.map((r) => ({ code: "edo_fail", id_organization: Number(r.id_organization), n: Number(r.n) }))];
}

module.exports = { PAGE, PAGE_API, STATES, ready, registerProvider, unregisterProvider, providers, connections, saveConnection, removeConnection, stateOf, enabled, assertFree, form, company, send, run, tick, syncNow, list, file, reject, remove, deliver, attach, cloudOpen, cloudCheck, cloudSign, billSource, linkBill, unlinkBill, ofBill, attention };
