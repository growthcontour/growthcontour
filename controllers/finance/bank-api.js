"use strict";

/**
 * Банки через API: Фінанси → Банківські виписки → "Підключення".
 *
 * Ядро не знає жодного банку. Банк додає модуль: registerProvider(code, {
 *   title, url,                        — назва і сторінка банку, де взяти ключ
 *   help,                              — ключ локалі: як отримати доступ
 *   fields: [{ key, label, secret, required }],
 *   pace,                              — найменша пауза між запитами одного підключення, мс
 *   overlap,                           — скільки останніх днів перечитувати щоразу (банк може провести платіж пізніше)
 *   accounts(ctx) → [{ remote_id, iban, currency, name, balance }],
 *   statement(ctx, { remote_id, iban, currency, from, to }) → { lines, opening, closing, reversed },
 *       період — у межах одного місяця; рядок: { ext_id, date, amount (зі знаком), currency, name, account, code, purpose, ref, pay_ref };
 *       closing: null — невідомий, undefined — не змінився; ext_id — незмінний номер операції в банку, pay_ref — номер платежу, створеного через API; reversed — ext_id сторнованих
 *   payments: {                        — якщо банк приймає платежі (підписує їх людина в кабінеті банку)
 *     check(order) → null | { key, vars },
 *     create(ctx, order) → { ref, pack, status }, status(ctx, ref) → { status, failed }, remove(ctx, ref)
 *   },
 *   reports: { upload(ctx, { code, files: [{ name, buffer }] }) } — якщо в кабінеті банку можна підписати й подати звітність;
 *       перший файл — основний. Повторне завантаження замінює попереднє, якщо його ще не подано
 * }). ctx = { cred, pace() } — pace() чекає дозволеної паузи перед кожним запитом.
 * Помилки провайдера: Error { status, message = ключ локалі, vars }; auth — ключ недійсний; soft — банк тимчасово не приймає
 * запити (регламент); uncertain — невідомо, чи створено платіж (відповідь загубилась).
 *
 *   <prefix>bank_connections          — підключення: організація, банк, ключі (AES-256-GCM), інтервал
 *   <prefix>bank_connections_accounts — рахунок банку ↔ рахунок грошей, до якої дати завантажено, остання помилка
 * Рядки потрапляють у ті самі виписки, що й файли (controllers/finance/bank.js importApi), і так само не задвоюються.
 * Одне підключення в один момент обслуговує один процес: позначка busy_until у базі.
 * Право finance.bank_api: view; add / edit / delete — підключення. Ключі назовні не віддаються ніколи.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const cipher = require("../../helpers/crypto");
const scope = require("../authorization/access-scope");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const T = { c: `\`${P}bank_connections\``, a: `\`${P}bank_connections_accounts\``, acc: `\`${P}money_accounts\``, org: `\`${P}organizations\``, ba: `\`${P}organizations_bank_accounts\``, p: `\`${P}payment_orders\`` };
const INTERVALS = [15, 30, 60, 180, 720, 1440];
/** Найбільша глибина першого завантаження */
const MAX_DAYS = 366;
/** Процес, що впав посеред роботи, звільнить підключення сам через стільки хвилин */
const BUSY_MIN = 10;
const FAILS_TO_SIGNAL = 3;

const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
const ymd = (v) => (v ? String(v).slice(0, 10) : null);
const today = () => require("./settlements").today();
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const text = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
const norm = (v) => String(v || "").replace(/\s/g, "").toUpperCase();
const json = (v, d) => {
	try {
		return v == null ? d : typeof v === "string" ? JSON.parse(v) : v;
	} catch (e) {
		return d;
	}
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ═══ Право і таблиці ═══ */
const PAGE = "finance.bank_api";
const PAGE_NAMES = { en: "Bank connections", uk: "Підключення банків", de: "Bankanbindungen", es: "Conexiones bancarias", fr: "Connexions bancaires", it: "Collegamenti bancari", pl: "Połączenia z bankami", nl: "Bankkoppelingen", pt: "Ligações bancárias", ja: "銀行接続", ko: "은행 연결", zh: "银行连接" };
let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await require("./payments").ready();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.c} (
				id INT UNSIGNED NOT NULL AUTO_INCREMENT,
				id_organization INT UNSIGNED NOT NULL,
				provider VARCHAR(32) NOT NULL COMMENT 'код банку з модуля',
				name VARCHAR(128) NOT NULL,
				cred_cipher VARBINARY(4096) NOT NULL,
				cred_iv VARBINARY(16) NOT NULL,
				cred_tag VARBINARY(16) NOT NULL,
				hint VARCHAR(8) NULL COMMENT 'останні символи ключа',
				remote JSON NULL COMMENT 'рахунки, які показав банк',
				interval_min SMALLINT UNSIGNED NOT NULL DEFAULT 30,
				active TINYINT(1) NOT NULL DEFAULT 1,
				busy_until DATETIME NULL COMMENT 'підключення обслуговує інший процес',
				id_user INT UNSIGNED NULL,
				date_add DATETIME NOT NULL,
				date_edit DATETIME NOT NULL,
				PRIMARY KEY (id), KEY idx_org (id_organization)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Банки через API: підключення'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.a} (
				id INT UNSIGNED NOT NULL AUTO_INCREMENT,
				id_connection INT UNSIGNED NOT NULL,
				id_account INT UNSIGNED NOT NULL COMMENT 'рахунок грошей',
				remote_id VARCHAR(64) NOT NULL COMMENT 'рахунок у банку',
				iban VARCHAR(64) NULL,
				currency CHAR(3) NOT NULL,
				date_from DATE NOT NULL COMMENT 'з якої дати завантажувати',
				synced_to DATE NULL COMMENT 'по яку дату завантажено',
				last_sync DATETIME NULL,
				next_at DATETIME NULL,
				fails INT UNSIGNED NOT NULL DEFAULT 0,
				last_error VARCHAR(1000) NULL COMMENT 'JSON: ключ локалі і значення',
				warn VARCHAR(1000) NULL COMMENT 'сторновані банком рядки, вже оброблені в системі',
				PRIMARY KEY (id), UNIQUE KEY uq_account (id_account), UNIQUE KEY uq_remote (id_connection, remote_id)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Банки через API: рахунки'`);
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'finance'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 5)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

/* ═══ Провайдери ═══ */
const PROVIDERS = new Map();
function registerProvider(code, p) {
	if (!/^[a-z][a-z0-9_]{1,23}$/.test(code)) throw new Error(`bank provider: ${code}`);
	for (const k of ["accounts", "statement"]) if (typeof p[k] !== "function") throw new Error(`bank provider ${code}: ${k}`);
	if (!Array.isArray(p.fields) || !p.fields.length) throw new Error(`bank provider ${code}: fields`);
	if (p.payments) for (const k of ["check", "create", "status", "remove"]) if (typeof p.payments[k] !== "function") throw new Error(`bank provider ${code}: payments.${k}`);
	PROVIDERS.set(code, p);
}
const unregisterProvider = (code) => PROVIDERS.delete(code);
const providers = () => [...PROVIDERS].map(([code, p]) => ({ code, title: p.title, url: p.url || null, help: p.help || null, payments: !!p.payments, reports: !!p.reports, fields: p.fields.map((f) => ({ key: f.key, label: f.label, secret: !!f.secret, required: !!f.required })) }));
function providerOf(code) {
	const p = PROVIDERS.get(code);
	if (!p) throw httpErr(409, "bankapi.e.provider");
	return p;
}

/** Паузи між запитами: { id підключення → час останнього запиту } */
const lastCall = new Map();
function ctxOf(c, cred) {
	const p = providerOf(c.provider);
	const key = c.id ? `c${c.id}` : `n${c.provider}:${cred[p.fields[0].key]}`;
	return {
		cred: cred || credOf(c),
		async pace() {
			const wait = (lastCall.get(key) || 0) + (p.pace || 0) - Date.now();
			// Час запиту бронюється до очікування: два одночасні виклики не підуть разом
			lastCall.set(key, Date.now() + Math.max(0, wait));
			if (wait > 0) await sleep(wait);
			if (lastCall.size > 1000) for (const [k, t] of lastCall) if (Date.now() - t > 3600000) lastCall.delete(k);
		},
	};
}
function credOf(c) {
	const s = cipher.decrypt(c.cred_cipher, c.cred_iv, c.cred_tag);
	if (!s) throw Object.assign(httpErr(409, "bankapi.e.decrypt"), { auth: true });
	return JSON.parse(s);
}

/* ═══ Доступ ═══ */
const allowed = (req) => (req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null);
function assertOrg(req, id) {
	const a = allowed(req);
	if (a && !a.includes(Number(id))) throw httpErr(403, "bankapi.e.forbidden");
}
async function rowOf(req, id) {
	const [[c]] = await pool.query(`SELECT * FROM ${T.c} WHERE id = ?`, [Number(id) || 0]);
	if (!c) throw httpErr(404, "bankapi.e.not_found");
	if (req) assertOrg(req, c.id_organization);
	return c;
}

/* ═══ Підключення ═══ */
const COLS = "c.id, c.id_organization, c.provider, c.name, c.hint, c.interval_min, c.active, c.remote, c.busy_until > NOW() AS busy";
async function list(req) {
	await ready();
	const al = allowed(req);
	const [rows] = await pool.query(`SELECT ${COLS}, o.name_short AS organization FROM ${T.c} c JOIN ${T.org} o ON o.id = c.id_organization${al ? " WHERE c.id_organization IN (?)" : ""} ORDER BY o.name_short, c.name, c.id`, al ? [al.length ? al : [0]] : []);
	const ids = rows.map((r) => Number(r.id));
	const ac = scope.clause(req, "accounts", "x.id_account");
	const [accs] = ids.length ? await pool.query(`SELECT x.*, m.name AS account, m.active AS account_active FROM ${T.a} x JOIN ${T.acc} m ON m.id = x.id_account WHERE x.id_connection IN (?)${ac.sql} ORDER BY m.name, x.id`, [ids, ...ac.params]) : [[]];
	return {
		rows: rows.map((r) => {
			const p = PROVIDERS.get(r.provider);
			const balances = new Map((json(r.remote, []) || []).map((x) => [x.remote_id, x.balance]));
			return {
				id: Number(r.id), id_organization: Number(r.id_organization), organization: r.organization, provider: r.provider, title: p ? p.title : r.provider, available: !!p, payments: !!(p && p.payments), name: r.name, hint: r.hint || "", interval_min: Number(r.interval_min), active: !!r.active, busy: !!Number(r.busy),
				accounts: accs.filter((a) => Number(a.id_connection) === Number(r.id)).map((a) => ({
					id: Number(a.id), id_account: Number(a.id_account), account: a.account, account_active: !!Number(a.account_active), remote_id: a.remote_id, iban: a.iban || "", currency: a.currency, date_from: ymd(a.date_from), synced_to: ymd(a.synced_to), last_sync: a.last_sync ? String(a.last_sync).slice(0, 16) : null, fails: Number(a.fails),
					error: json(a.last_error, null), reversed: json(a.warn, null), balance: balances.get(a.remote_id) || null,
				})),
			};
		}),
	};
}

/** Зберегти підключення: ключі перевіряються запитом до банку; порожнє секретне поле при зміні — лишити попереднє */
async function save(req, b) {
	await ready();
	const id = Number(b.id) || 0;
	const old = id ? await rowOf(req, id) : null;
	const code = old ? old.provider : text(b.provider, 32);
	const p = providerOf(code);
	const idOrg = old ? Number(old.id_organization) : Number(b.id_organization) || 0;
	assertOrg(req, idOrg);
	const [[org]] = await pool.query(`SELECT id FROM ${T.org} WHERE id = ?`, [idOrg]);
	if (!org) throw httpErr(400, "bankapi.e.organization");
	const name = text(b.name, 128) || p.title;
	const every = INTERVALS.includes(Number(b.interval_min)) ? Number(b.interval_min) : 30;
	const active = b.active !== false;
	let prev = {};
	if (old)
		try {
			prev = credOf(old);
		} catch (e) {
			prev = {}; // ключ шифрування змінився: доступ доведеться ввести заново
		}
	const input = b.cred && typeof b.cred === "object" ? b.cred : {};
	const cred = {};
	for (const f of p.fields) {
		const v = text(input[f.key], 2000);
		cred[f.key] = v || (f.secret || input[f.key] === undefined ? prev[f.key] || "" : "");
		if (f.required && !cred[f.key]) throw httpErr(400, "bankapi.e.required", { field: { key: f.label } });
	}
	const changed = !old || JSON.stringify(cred) !== JSON.stringify(prev);
	const row = { name, interval_min: every, active: active ? 1 : 0 };
	if (changed) {
		// Нові ключі: спершу банк має їх прийняти
		const remote = await p.accounts(ctxOf(old || { provider: code }, cred));
		const secret = p.fields.find((f) => f.secret) || p.fields[0];
		const enc = cipher.encrypt(JSON.stringify(cred));
		Object.assign(row, { cred_cipher: enc.cipher, cred_iv: enc.iv, cred_tag: enc.tag, hint: String(cred[secret.key]).length > 8 ? cipher.last4(cred[secret.key]) : null, remote: JSON.stringify(remote) });
	}
	if (old) {
		await pool.query(`UPDATE ${T.c} SET ?, date_edit = NOW() WHERE id = ?`, [row, id]);
		// Інший ключ міг виправити помилку: наступна спроба — одразу
		await pool.query(`UPDATE ${T.a} SET next_at = NULL${changed ? ", fails = 0, last_error = NULL" : ""} WHERE id_connection = ?`, [id]);
		return { id };
	}
	const [r] = await pool.query(`INSERT INTO ${T.c} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...row, id_organization: idOrg, provider: code, id_user: req.user.userId || req.user.id }]);
	return { id: Number(r.insertId) };
}

/** Видалити підключення: завантажені виписки лишаються */
async function remove(req, id) {
	await ready();
	const c = await rowOf(req, id);
	const [[open]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.p} WHERE id_connection = ? AND status = 'exported' AND bank_ref IS NOT NULL`, [c.id]);
	if (Number(open.n)) throw httpErr(409, "bankapi.e.open_payments", { n: Number(open.n) });
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(`DELETE FROM ${T.a} WHERE id_connection = ?`, [c.id]);
		await conn.query(`DELETE FROM ${T.c} WHERE id = ?`, [c.id]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { id: Number(c.id) };
}

/**
 * Рахунки банку для вибору: збережений список або свіжий (refresh).
 * Рахунок грошей з тим самим IBAN пропонується сам.
 */
async function remoteAccounts(req, id, refresh) {
	await ready();
	const c = await rowOf(req, id);
	let remote = json(c.remote, []) || [];
	if (refresh) {
		remote = await providerOf(c.provider).accounts(ctxOf(c));
		await pool.query(`UPDATE ${T.c} SET remote = ? WHERE id = ?`, [JSON.stringify(remote), c.id]);
	}
	const [linked] = await pool.query(`SELECT * FROM ${T.a}`);
	const [own] = await pool.query(`SELECT a.id, a.name, a.currency, a.opening_date, b.account_number FROM ${T.acc} a LEFT JOIN ${T.ba} b ON b.id = a.id_bank_account WHERE a.id_organization = ? AND a.type = 'bank' AND a.active = 1 ORDER BY a.sort_order, a.name`, [c.id_organization]);
	const mine = own.filter((a) => scope.has(req, "accounts", a.id));
	const month = `${today().slice(0, 7)}-01`;
	const takenBy = new Map(linked.filter((x) => Number(x.id_connection) !== Number(c.id)).map((x) => [Number(x.id_account), true]));
	const free = mine.filter((a) => !takenBy.has(Number(a.id)));
	return {
		id: Number(c.id),
		rows: remote.map((r) => {
			const l = linked.find((x) => Number(x.id_connection) === Number(c.id) && x.remote_id === r.remote_id);
			const same = l ? null : free.find((a) => a.currency === r.currency && r.iban && norm(a.account_number) === norm(r.iban));
			const start = same && ymd(same.opening_date) > month ? ymd(same.opening_date) : month;
			return { ...r, id_account: l ? Number(l.id_account) : same ? Number(same.id) : null, date_from: l ? ymd(l.date_from) : start, linked: !!l };
		}),
		accounts: free.map((a) => ({ id: Number(a.id), name: a.name, currency: a.currency })),
	};
}

async function saveAccounts(req, b) {
	await ready();
	const c = await rowOf(req, b.id);
	const remote = new Map((json(c.remote, []) || []).map((r) => [r.remote_id, r]));
	const day = today();
	const rows = (b.rows || []).filter((r) => Number(r.id_account));
	if (new Set(rows.map((r) => Number(r.id_account))).size !== rows.length || new Set(rows.map((r) => r.remote_id)).size !== rows.length) throw httpErr(400, "bankapi.e.twice");
	const [have] = await pool.query(`SELECT * FROM ${T.a} WHERE id_connection = ?`, [c.id]);
	for (const r of rows) {
		const x = remote.get(r.remote_id);
		if (!x) throw httpErr(400, "bankapi.e.remote");
		const [[a]] = await pool.query(`SELECT id, name, id_organization, type, currency FROM ${T.acc} WHERE id = ?`, [Number(r.id_account)]);
		if (!a || a.type !== "bank" || Number(a.id_organization) !== Number(c.id_organization)) throw httpErr(400, "bankapi.e.account");
		scope.assert(req, "accounts", a.id);
		if (a.currency !== x.currency) throw httpErr(400, "bankapi.e.currency", { account: a.name, a: a.currency, b: x.currency });
		if (!isDate(r.date_from) || r.date_from > day || r.date_from < addDays(day, -MAX_DAYS)) throw httpErr(400, "bankapi.e.date_from", { days: MAX_DAYS });
		const [[busy]] = await pool.query(`SELECT id FROM ${T.a} WHERE id_account = ? AND id_connection <> ?`, [a.id, c.id]);
		if (busy) throw httpErr(409, "bankapi.e.taken", { account: a.name });
	}
	const keep = new Set(rows.map((r) => r.remote_id));
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		// Недоступний користувачеві рахунок у формі не показано — він лишається підключеним
		for (const h of have) if (!keep.has(h.remote_id) && scope.has(req, "accounts", h.id_account)) await conn.query(`DELETE FROM ${T.a} WHERE id = ?`, [h.id]);
		// Інший рахунок грошей — новий запис із початку; спершу видаляються всі такі, щоб два рахунки можна було поміняти місцями
		const moved = have.filter((h) => rows.some((r) => r.remote_id === h.remote_id && Number(r.id_account) !== Number(h.id_account)));
		if (moved.length) await conn.query(`DELETE FROM ${T.a} WHERE id IN (?)`, [moved.map((h) => h.id)]);
		for (const r of rows) {
			const x = remote.get(r.remote_id);
			const h = have.find((y) => y.remote_id === r.remote_id && !moved.includes(y));
			if (h) {
				// Раніша дата — завантажити від початку; завантажене не задвоїться
				const again = r.date_from < ymd(h.date_from);
				await conn.query(`UPDATE ${T.a} SET id_account = ?, date_from = ?, next_at = NULL${again ? ", synced_to = NULL" : ""} WHERE id = ?`, [Number(r.id_account), r.date_from, h.id]);
			} else await conn.query(`INSERT INTO ${T.a} (id_connection, id_account, remote_id, iban, currency, date_from) VALUES (?, ?, ?, ?, ?, ?)`, [c.id, Number(r.id_account), x.remote_id, x.iban || null, x.currency, r.date_from]);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		if (e.code === "ER_DUP_ENTRY") throw httpErr(409, "bankapi.e.twice");
		throw e;
	} finally {
		conn.release();
	}
	return { id: Number(c.id), n: rows.length };
}

/* ═══ Завантаження ═══ */
/** Відрізки в межах одного місяця: залишки на кінець місяця потрібні для звірки виписки */
function chunks(from, to) {
	const out = [];
	for (let a = from; a <= to; ) {
		const [y, m] = a.split("-").map(Number);
		const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
		const b = end < to ? end : to;
		out.push({ from: a, to: b });
		a = addDays(b, 1);
	}
	return out;
}
/** Пауза після невдач: інтервал, подвоєний за кожну наступну, не більше доби */
const backoff = (every, fails) => Math.min(1440, every * 2 ** Math.min(10, Math.max(0, fails - 1)));

const claim = async (id) => (await pool.query(`UPDATE ${T.c} SET busy_until = DATE_ADD(NOW(), INTERVAL ${BUSY_MIN} MINUTE) WHERE id = ? AND (busy_until IS NULL OR busy_until < NOW())`, [id]))[0].affectedRows === 1;
const beat = (id) => pool.query(`UPDATE ${T.c} SET busy_until = DATE_ADD(NOW(), INTERVAL ${BUSY_MIN} MINUTE) WHERE id = ?`, [id]);
const release = (id) => pool.query(`UPDATE ${T.c} SET busy_until = NULL WHERE id = ?`, [id]);
const packError = (e) => JSON.stringify(e.status ? { key: e.message, vars: e.vars || {} } : { key: "bankapi.e.server", vars: {} }).slice(0, 1000);

async function syncAccount(c, a, ctx) {
	const p = providerOf(c.provider);
	const day = today();
	const start = ymd(a.date_from);
	let from = a.synced_to ? addDays(ymd(a.synced_to), -(p.overlap || 5)) : start;
	if (from < start) from = start;
	let added = 0;
	const reversed = [];
	for (const x of chunks(from, day)) {
		const r = await p.statement(ctx, { remote_id: a.remote_id, iban: a.iban, currency: a.currency, ...x });
		const wrong = r.lines.find((l) => l.currency && l.currency !== a.currency);
		if (wrong) throw httpErr(409, "bankapi.e.currency", { account: a.account, a: a.currency, b: wrong.currency });
		const done = await require("./bank").importApi({ id_account: a.id_account, provider: c.provider, ...x, ...r });
		added += done.added;
		reversed.push(...done.reversed);
		await pool.query(`UPDATE ${T.a} SET synced_to = ? WHERE id = ?`, [x.to, a.id]);
		await beat(c.id);
	}
	return { added, reversed };
}

/** Одне підключення: рахунки, яким час (force — усі). Повертає null, якщо його вже обслуговують */
async function run(id, { force = false } = {}) {
	await ready();
	if (!(await claim(id))) return null;
	const out = { added: 0, errors: 0 };
	try {
		const c = await rowOf(null, id);
		if (!c.active || !PROVIDERS.has(c.provider)) return out;
		const [accs] = await pool.query(`SELECT x.*, m.name AS account FROM ${T.a} x JOIN ${T.acc} m ON m.id = x.id_account WHERE x.id_connection = ? AND m.active = 1${force ? "" : " AND (x.next_at IS NULL OR x.next_at <= NOW())"} ORDER BY x.id`, [id]);
		let ctx = null;
		for (const a of accs) {
			try {
				ctx = ctx || ctxOf(c);
				const r = await syncAccount(c, a, ctx);
				out.added += r.added;
				await pool.query(`UPDATE ${T.a} SET last_sync = NOW(), next_at = DATE_ADD(NOW(), INTERVAL ? MINUTE), fails = 0, last_error = NULL, warn = ? WHERE id = ?`, [Number(c.interval_min), r.reversed.length ? JSON.stringify(r.reversed.slice(0, 10)) : null, a.id]);
			} catch (e) {
				out.errors++;
				if (!e.status) logging.error("[bank api]", c.provider, a.id, e);
				// Регламент банку — не збій: повторити звичайним кроком і не лічити невдачею
				const fails = e.soft ? Number(a.fails) : Number(a.fails) + 1;
				await pool.query(`UPDATE ${T.a} SET next_at = DATE_ADD(NOW(), INTERVAL ? MINUTE), fails = ?, last_error = ? WHERE id = ?`, [e.auth ? 1440 : e.soft ? 15 : backoff(Number(c.interval_min), fails), fails, packError(e), a.id]);
				if (e.auth || e.soft) {
					// Той самий ключ не прийме й решту рахунків
					const rest = accs.slice(accs.indexOf(a) + 1).map((x) => x.id);
					if (rest.length) await pool.query(`UPDATE ${T.a} SET next_at = DATE_ADD(NOW(), INTERVAL ? MINUTE), fails = fails + ?, last_error = ? WHERE id IN (?)`, [e.auth ? 1440 : 15, e.soft ? 0 : 1, packError(e), rest]);
					break;
				}
			}
		}
		if (ctx && !out.errors) await syncPayments(c, ctx);
	} finally {
		await release(id).catch((e) => logging.error(e));
	}
	return out;
}

/** Стан платежів, створених у банку: підписано чи ще чекає. Виконання закриває рядок виписки */
async function syncPayments(c, ctx) {
	const p = providerOf(c.provider);
	if (!p.payments) return;
	const [rows] = await pool.query(`SELECT id, bank_ref FROM ${T.p} WHERE id_connection = ? AND status = 'exported' AND bank_ref IS NOT NULL AND date_sent > DATE_SUB(NOW(), INTERVAL 60 DAY) ORDER BY id DESC LIMIT 30`, [c.id]);
	for (const r of rows) {
		try {
			const s = await p.payments.status(ctx, r.bank_ref);
			if (s && s.failed) {
				// Банк забракував або платіж видалили в кабінеті: інструкцію можна надіслати знову
				await pool.query(`UPDATE ${T.p} SET status = 'ready', bank_state = 'rejected', bank_error = ?, bank_status = NULL, bank_ref = NULL, bank_pack = NULL, date_edit = NOW() WHERE id = ? AND bank_ref = ? AND status = 'exported'`, [String(s.status).slice(0, 64), r.id, r.bank_ref]);
			} else if (s && s.status) await pool.query(`UPDATE ${T.p} SET bank_status = ? WHERE id = ? AND bank_ref = ?`, [String(s.status).slice(0, 64), r.id, r.bank_ref]);
		} catch (e) {
			if (!e.status) logging.error("[bank api] payment status", r.id, e);
			if (e.auth || e.soft) return;
		}
	}
}

/** За розкладом (ведучий процес, щохвилини): підключення, яким час. Різні банки — одночасно */
async function tick() {
	await ready();
	if (!PROVIDERS.size) return;
	const [rows] = await pool.query(`SELECT DISTINCT c.id FROM ${T.c} c JOIN ${T.a} x ON x.id_connection = c.id WHERE c.active = 1 AND c.provider IN (?) AND (c.busy_until IS NULL OR c.busy_until < NOW()) AND (x.next_at IS NULL OR x.next_at <= NOW()) LIMIT 50`, [[...PROVIDERS.keys()]]);
	await Promise.all(rows.map((r) => run(Number(r.id)).catch((e) => logging.error("[bank api]", r.id, e))));
}

/** Кнопка "Забрати виписки": у фоні, бо банк може дозволяти один запит на хвилину. Стан показує список */
async function start(req, id = null) {
	await ready();
	const { rows } = await list(req);
	const todo = rows.filter((c) => (!id || c.id === Number(id)) && c.active && c.available && c.accounts.length);
	if (!todo.length) throw httpErr(409, "bankapi.e.nothing");
	for (const c of todo) run(c.id, { force: true }).catch((e) => logging.error("[bank api]", c.id, e));
	return { started: todo.length };
}

/** Рахунки, які не завантажуються: сигнал на столі бухгалтера */
async function problems(req, ids) {
	await ready();
	if (!ids.length) return [];
	const ac = scope.clause(req, "accounts", "x.id_account");
	const [rows] = await pool.query(`SELECT c.id_organization, COUNT(*) AS n FROM ${T.a} x JOIN ${T.c} c ON c.id = x.id_connection WHERE c.active = 1 AND c.id_organization IN (?) AND (x.fails >= ${FAILS_TO_SIGNAL} OR x.warn IS NOT NULL)${ac.sql} GROUP BY c.id_organization`, [ids, ...ac.params]);
	return rows.map((r) => ({ id_organization: Number(r.id_organization), n: Number(r.n) }));
}

/** Видалено виписку, завантажену з банку: її період завантажиться знову */
const rewind = (idAccount, from) => pool.query(`UPDATE ${T.a} SET synced_to = ?, next_at = NULL WHERE id_account = ? AND synced_to >= ?`, [from, Number(idAccount), from]);

/* ═══ Платежі (controllers/finance/payments.js) ═══ */
/** Підключення рахунку, з якого можна платити, або null */
async function payer(idAccount) {
	await ready();
	const [[c]] = await pool.query(`SELECT c.*, x.iban FROM ${T.a} x JOIN ${T.c} c ON c.id = x.id_connection WHERE x.id_account = ? AND c.active = 1`, [Number(idAccount)]);
	const p = c && PROVIDERS.get(c.provider);
	return p && p.payments ? { id: Number(c.id), iban: c.iban, title: p.title, api: p.payments, ctx: () => ctxOf(c) } : null;
}
/** Те саме за номером підключення: рахунок могли відв'язати після відправки */
async function payerById(id) {
	await ready();
	const [[c]] = await pool.query(`SELECT * FROM ${T.c} WHERE id = ?`, [Number(id) || 0]);
	const p = c && PROVIDERS.get(c.provider);
	return p && p.payments ? { id: Number(c.id), title: p.title, api: p.payments, ctx: () => ctxOf(c) } : null;
}
/** Рахунки грошей, з яких платежі йдуть у банк напряму */
async function payingAccounts() {
	await ready();
	const codes = [...PROVIDERS].filter(([, p]) => p.payments).map(([code]) => code);
	if (!codes.length) return [];
	const [rows] = await pool.query(`SELECT x.id_account FROM ${T.a} x JOIN ${T.c} c ON c.id = x.id_connection WHERE c.active = 1 AND c.provider IN (?)`, [codes]);
	return rows.map((r) => Number(r.id_account));
}

/* ═══ Звітність через кабінет банку ═══ */
/** Підключення організацій, через які можна передати звіт на підпис: [{ id, id_organization, name }] */
async function reportChannels(orgs) {
	const codes = [...PROVIDERS].filter(([, p]) => p.reports).map(([code]) => code);
	if (!codes.length || !orgs.length) return [];
	await ready();
	const [rows] = await pool.query(`SELECT id, id_organization, name FROM ${T.c} WHERE id_organization IN (?) AND provider IN (?) AND active = 1 ORDER BY id`, [orgs, codes]);
	return rows.map((r) => ({ id: Number(r.id), id_organization: Number(r.id_organization), name: r.name }));
}
async function uploadReport(idOrg, idConnection, doc) {
	await ready();
	const [[c]] = await pool.query(`SELECT * FROM ${T.c} WHERE id = ? AND id_organization = ? AND active = 1`, [Number(idConnection) || 0, Number(idOrg)]);
	if (!c) throw httpErr(404, "bankapi.e.not_found");
	const p = providerOf(c.provider);
	if (!p.reports) throw httpErr(409, "bankapi.e.provider");
	await p.reports.upload(ctxOf(c), doc);
	return { service: c.name };
}

module.exports = { reportChannels, uploadReport, INTERVALS, MAX_DAYS, ready, registerProvider, unregisterProvider, providers, list, save, remove, remoteAccounts, saveAccounts, chunks, backoff, run, tick, start, problems, rewind, payer, payerById, payingAccounts };
