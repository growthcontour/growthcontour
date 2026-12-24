"use strict";

/**
 * Банківські виписки (етап F6 обліку).
 *
 * Імпорт: файл (camt.053, MT940, CSV — controllers/finance/bank-parsers.js) у рахунок грошей → виписка
 * (<prefix>bank_statements) і рядки (<prefix>bank_statement_lines). Рядок, уже завантажений раніше (той самий відбиток:
 * дата, сума, референс, рахунок і призначення), не задвоюється. Валюта рядка — валюта рахунку.
 *
 * Автоматична обробка кожного нового рядка (по черзі, перше спрацювання):
 *   1. existing — наявна операція того ж рахунку (або без рахунку тієї ж організації й валюти), той самий напрям і сума,
 *                 дата ±3 дні, ще не зіставлена з іншим рядком (оплати замовлень, які вже прийшли з сайту / еквайрингу);
 *   2. order    — у призначенні номер замовлення цієї організації, борг за ним покриває суму → надходження по замовленню;
 *   3. rule     — правила користувача (<prefix>bank_rules): напрям, призначення / назва / код контрагента, межі суми →
 *                 операція з потрібною статтею, контрагентом, видом (комісія тощо);
 *   4. party    — запам'ятований контрагент (<prefix>bank_party_links: рахунок або код з виписки → клієнт / постачальник),
 *                 інакше код збігся з ідентифікатором клієнта або податковим номером постачальника → оплата від клієнта /
 *                 постачальнику.
 * Решта — "нові": вручну зіставити з наявними операціями, створити одну чи кілька операцій (розподіл платежу між
 * замовленнями, договорами, статтями) або позначити "пропустити". При ручній обробці контрагента можна запам'ятати.
 * Скасування обробки: створені з рядка операції анулюються, зіставлені — лише відв'язуються.
 *
 * Банки через API (controllers/finance/bank-api.js) кладуть рядки сюди ж: importApi — одна виписка на місяць, номер операції
 * в банку — ext_id. Той самий рядок із файлу і з API не задвоюється (sameLine), у якому б порядку їх не завантажили.
 *
 * Звірка: сальдо на кінець виписки з файлу порівнюється із залишком рахунку в системі на ту ж дату.
 * Право finance.bank: view; add — завантажувати; edit — обробляти, правила; delete — видаляти виписки.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const scope = require("../authorization/access-scope");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");
const parsers = require("./bank-parsers");

const P = config.get("configDatabase").prefix;
const T = {
	st: `\`${P}bank_statements\``,
	ln: `\`${P}bank_statement_lines\``,
	lo: `\`${P}bank_lines_operations\``,
	rules: `\`${P}bank_rules\``,
	links: `\`${P}bank_party_links\``,
	ops: `\`${P}money_operations\``,
	acc: `\`${P}money_accounts\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const MAX_FILE = 10 * 1024 * 1024;
const DATE_WINDOW = 3;

/* ═══ Право ═══ */
const PAGE = "finance.bank";
const PAGE_NAMES = { en: "Bank statements", uk: "Банківські виписки", de: "Kontoauszüge", es: "Extractos bancarios", fr: "Relevés bancaires", it: "Estratti conto", pl: "Wyciągi bankowe", nl: "Bankafschriften", pt: "Extratos bancários", ja: "銀行明細", ko: "은행 거래내역", zh: "银行对账单" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./money").ready();
			await addColumns();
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
			pageReady = null;
			throw e;
		});
	return pageReady;
}

async function addColumns() {
	const table = `${P}bank_statement_lines`;
	const [cols] = await pool.query(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]);
	const have = new Set(cols.map((x) => x.c));
	if (!have.has("ext_id")) await pool.query(`ALTER TABLE ${T.ln} ADD COLUMN ext_id VARCHAR(128) NULL COMMENT 'номер операції в банку (API)', ADD UNIQUE KEY uq_account_ext (id_account, ext_id)`);
	if (!have.has("pay_ref")) await pool.query(`ALTER TABLE ${T.ln} ADD COLUMN pay_ref VARCHAR(64) NULL COMMENT 'платіж, створений у банку через API'`);
}

/* ═══ Доступ ═══ */
const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function orgClause(req, col) {
	const a = allowedOf(req);
	if (!a) return { sql: "", params: [] };
	return a.length ? { sql: ` AND ${col} IN (?)`, params: [a] } : { sql: " AND 1 = 0", params: [] };
}
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "bank.e.forbidden");
}
async function accountOf(req, id, conn = pool) {
	const [[a]] = await conn.query(`SELECT id, id_organization, currency, type, active, name, import_profile FROM ${T.acc} WHERE id = ?`, [Number(id) || 0]);
	if (!a) throw httpErr(400, "bank.e.account");
	assertOrg(req, a.id_organization);
	scope.assert(req, "accounts", a.id);
	return a;
}
const profileOf = (a) => {
	try {
		return a.import_profile ? (typeof a.import_profile === "string" ? JSON.parse(a.import_profile) : a.import_profile) : null;
	} catch (e) {
		return null;
	}
};

/* ═══ Імпорт ═══ */

/** Перегляд CSV: колонки і перші рядки для налаштування профілю */
function preview(buf, profile) {
	const t = parsers.decode(buf);
	const format = parsers.detect(t);
	if (format !== "csv") return { format };
	const { delimiter, headers, rows } = parsers.csvRows(t, profile || {});
	return { format, delimiter, headers, sample: rows.slice(0, 5) };
}

const norm = (s) =>
	String(s || "")
		.toUpperCase()
		.replace(/[\s\-.]/g, "");
const hashOf = (l, idAccount) => crypto.createHash("sha1").update([idAccount, l.date, money.D(l.amount).toFixed(4), l.ref || "", norm(l.account), (l.purpose || "").slice(0, 300)].join("|")).digest("hex");

/**
 * Чи це той самий рух коштів з іншого джерела (файл ↔ API): дата й сума вже збіглися.
 * Різний рахунок, код або призначення — різні платежі; коли порівняти нічого, крім суми, — теж різні: краще показати зайвий рядок, ніж загубити.
 */
const letters = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
function sameLine(a, b) {
	const [ra, rb] = [norm(a.ref), norm(b.ref)];
	if (ra.length >= 6 && ra === rb) return true;
	const [ia, ib, ca, cb] = [norm(a.account), norm(b.account), norm(a.code), norm(b.code)];
	if ((ia && ib && ia !== ib) || (ca && cb && ca !== cb)) return false;
	const [pa, pb] = [letters(a.purpose), letters(b.purpose)];
	if (pa && pb) return pa.startsWith(pb) || pb.startsWith(pa);
	return !!(ia && ib) || !!(ca && cb);
}
const cut = (v, n) => (v ? String(v).slice(0, n) : null);
/** Рядки в базу; повертає id доданих. claimed — рядки бази, вже зайняті рядками цього ж завантаження */
async function storeLines(conn, a, idStatement, lines) {
	const dp = money.decimalsOf(a.currency);
	const added = [];
	const claimed = new Set();
	for (const l of lines) {
		if (l.currency && l.currency !== a.currency) continue; // рядок в іншій валюті (мультивалютна виписка) — не цей рахунок
		const amount = money.D(l.amount).round(dp).toFixed(4);
		if (l.ext_id) {
			const [[known]] = await conn.query(`SELECT id FROM ${T.ln} WHERE id_account = ? AND ext_id = ?`, [a.id, l.ext_id]);
			if (known) continue;
		}
		const [near] = await conn.query(
			`SELECT id, bank_ref AS ref, counterparty_account AS account, counterparty_code AS code, purpose FROM ${T.ln} WHERE id_account = ? AND line_date = ? AND amount = ? AND ext_id IS ${l.ext_id ? "NULL" : "NOT NULL"} ORDER BY id`,
			[a.id, l.date, amount]
		);
		const twin = near.find((x) => !claimed.has(Number(x.id)) && sameLine(x, l));
		if (twin) {
			claimed.add(Number(twin.id));
			if (l.ext_id) await conn.query(`UPDATE ${T.ln} SET ext_id = ?, pay_ref = ? WHERE id = ?`, [l.ext_id, cut(l.pay_ref, 64), twin.id]);
			continue;
		}
		const [ins] = await conn.query(
			`INSERT IGNORE INTO ${T.ln} (id_statement, id_account, line_date, amount, currency, counterparty_name, counterparty_account, counterparty_code, purpose, bank_ref, ext_id, pay_ref, hash, status, date_add, date_edit)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', NOW(), NOW())`,
			[
				idStatement, a.id, l.date, amount, a.currency, cut(l.name, 255), l.account ? cut(String(l.account).replace(/\s/g, ""), 64) : null, l.code ? cut(String(l.code).replace(/\s/g, ""), 64) : null, cut(l.purpose, 1000), cut(l.ref, 128),
				l.ext_id || null, cut(l.pay_ref, 64), l.ext_id ? crypto.createHash("sha1").update(`${a.id}|api|${l.ext_id}`).digest("hex") : hashOf(l, a.id),
			]
		);
		if (ins.affectedRows) added.push(Number(ins.insertId));
	}
	return added;
}

/**
 * Рядки з банку через API за відрізок одного місяця (from … to): у виписку цього місяця, що доповнюється щоразу.
 * closing: null — банк залишку не дав, undefined — він не змінився відтоді, як завантажували.
 * reversed — операції, які банк сторнував: неопрацьований рядок пропускається; оброблені повертаються, щоб їх перевірила людина.
 */
async function importApi({ id_account, provider, from, to, lines = [], opening, closing, reversed = [] }) {
	await ready();
	const [[a]] = await pool.query(`SELECT id, id_organization, currency FROM ${T.acc} WHERE id = ?`, [id_account]);
	if (!a) throw httpErr(400, "bank.e.account");
	const format = `api_${provider}`.slice(0, 32);
	const month = `${from.slice(0, 7)}-01`;
	const last = new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)), 0)).toISOString().slice(0, 10);
	const conn = await pool.getConnection();
	let added = [];
	const bad = [];
	try {
		await conn.beginTransaction();
		const [[st]] = await conn.query(`SELECT id, period_from, period_to FROM ${T.st} WHERE id_account = ? AND format = ? AND period_from BETWEEN ? AND ? ORDER BY id DESC LIMIT 1 FOR UPDATE`, [a.id, format, month, last]);
		let id = st ? Number(st.id) : 0;
		if (!id && lines.length)
			id = Number((await conn.query(
				`INSERT INTO ${T.st} (id_organization, id_account, format, file_name, period_from, period_to, opening_balance, closing_balance, lines_total, lines_new, id_user, date_add) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0, 0, NULL, NOW())`,
				[a.id_organization, a.id, format, from, to, opening ?? null, closing ?? null]
			))[0].insertId);
		if (id) {
			added = await storeLines(conn, a, id, lines);
			if (st) {
				const first = String(st.period_from).slice(0, 10);
				const end = String(st.period_to).slice(0, 10);
				const set = { period_from: from < first ? from : first, period_to: to > end ? to : end };
				if (from <= first && opening != null) set.opening_balance = opening;
				// Банк не дав залишку на нову дату — старий до неї не стосується
				if (to >= end && closing !== undefined) set.closing_balance = closing;
				await conn.query(`UPDATE ${T.st} SET ? WHERE id = ?`, [set, id]);
			}
			await conn.query(`UPDATE ${T.st} SET lines_total = lines_total + ?, lines_new = lines_new + ? WHERE id = ?`, [added.length, added.length, id]);
		}
		if (reversed.length) {
			const [rows] = await conn.query(`SELECT id, status, line_date, amount, currency FROM ${T.ln} WHERE id_account = ? AND ext_id IN (?) FOR UPDATE`, [a.id, reversed]);
			for (const r of rows)
				if (r.status === "new") await conn.query(`UPDATE ${T.ln} SET status = 'ignored', date_edit = NOW() WHERE id = ?`, [r.id]);
				else if (r.status === "matched") bad.push({ date: String(r.line_date).slice(0, 10), amount: money.D(r.amount).toFixed(money.decimalsOf(r.currency)) });
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	// Лише нові рядки: залишені людині не перебираються щоразу (для цього є "Обробити нові за правилами")
	if (added.length) await autoProcess({ ids: added });
	return { added: added.length, reversed: bad };
}

async function importFile(req, { id_account, buffer, file_name, format = "auto", profile = null, save_profile = false }) {
	await ready();
	if (!buffer || !buffer.length) throw httpErr(400, "bank.e.file");
	if (buffer.length > MAX_FILE) throw httpErr(400, "bank.e.file_size");
	const a = await accountOf(req, id_account);
	if (!a.active) throw httpErr(409, "bank.e.inactive");
	const prof = profile || profileOf(a);
	const parsed = parsers.parse(buffer, { fileName: file_name, format, profile: prof });
	// Валюта файлу має збігатися з валютою рахунку (якщо файл її знає)
	if (parsed.currency && parsed.currency !== a.currency) throw httpErr(400, "bank.e.currency", { file: parsed.currency, account: a.currency });
	if (parsed.format === "csv" && profile && save_profile) await pool.query(`UPDATE ${T.acc} SET import_profile = ? WHERE id = ?`, [JSON.stringify(profile), a.id]);
	const idUser = req.user.userId || req.user.id;
	const conn = await pool.getConnection();
	let idStatement;
	let added = 0;
	try {
		await conn.beginTransaction();
		const [r] = await conn.query(
			`INSERT INTO ${T.st} (id_organization, id_account, format, file_name, period_from, period_to, opening_balance, closing_balance, lines_total, lines_new, id_user, date_add)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NOW())`,
			[a.id_organization, a.id, parsed.format, String(file_name || "").slice(0, 255) || null, parsed.from, parsed.to, parsed.opening, parsed.closing, parsed.lines.length, idUser]
		);
		idStatement = r.insertId;
		added = (await storeLines(conn, a, idStatement, parsed.lines)).length;
		await conn.query(`UPDATE ${T.st} SET lines_new = ? WHERE id = ?`, [added, idStatement]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	const auto = await autoProcess({ id_statement: idStatement });
	return { id: idStatement, total: parsed.lines.length, added, duplicates: parsed.lines.length - added, ...auto };
}

/* ═══ Автоматична обробка ═══ */
async function autoProcess({ id_statement = null, ids = null } = {}) {
	await require("./payments").ready();
	const where = id_statement ? "l.id_statement = ?" : "l.id IN (?)";
	const [lines] = await pool.query(`SELECT l.*, a.id_organization FROM ${T.ln} l JOIN ${T.acc} a ON a.id = l.id_account WHERE ${where} AND l.status = 'new' ORDER BY l.line_date, l.id`, [id_statement || ids]);
	const [rules] = await pool.query(`SELECT * FROM ${T.rules} WHERE active = 1 ORDER BY sort_order, id`);
	const stats = { existing: 0, payment: 0, order: 0, rule: 0, party: 0, left: 0 };
	for (const l of lines) {
		try {
			const how = await processLine(l, rules);
			if (how) stats[how]++;
			else stats.left++;
		} catch (e) {
			logging.error("[bank auto]", l.id, e);
			stats.left++;
		}
	}
	return stats;
}

const isIn = (l) => money.D(l.amount).sign() > 0;
const absAmt = (l) => money.D(l.amount).abs();

/** Наявна незіставлена операція: той самий рахунок (або без рахунку), напрям, сума, дата ±DATE_WINDOW */
async function findExisting(conn, l, { exact = true } = {}) {
	const types = isIn(l) ? ["receipt"] : ["payment", "fee"];
	const [rows] = await conn.query(
		`SELECT o.id, o.id_account, ABS(DATEDIFF(DATE(o.op_date), ?)) AS gap FROM ${T.ops} o
		  WHERE o.status = 'posted' AND o.type IN (?) AND o.currency = ? AND o.id_organization = ?
		    AND (o.id_account = ? OR o.id_account IS NULL) ${exact ? "AND o.amount = ?" : ""}
		    AND o.op_date BETWEEN DATE_SUB(?, INTERVAL ${DATE_WINDOW} DAY) AND DATE_ADD(?, INTERVAL ${DATE_WINDOW + 1} DAY)
		    AND NOT EXISTS (SELECT 1 FROM ${T.lo} x WHERE x.id_operation = o.id)
		  ORDER BY (o.id_account IS NULL), gap, o.id LIMIT 20`,
		[l.line_date, types, l.currency, l.id_organization, l.id_account, ...(exact ? [absAmt(l).toFixed(4)] : []), l.line_date, l.line_date]
	);
	return rows;
}

/** Номер замовлення в призначенні: числа й коди з 3+ символів, звіряються з reference / external_number / id */
async function findOrder(conn, l) {
	if (!isIn(l) || !l.purpose) return null;
	const tokens = [...new Set((String(l.purpose).match(/[A-Za-z0-9][A-Za-z0-9\-_/]{2,31}/g) || []).filter((t) => /\d/.test(t)))].slice(0, 20);
	if (!tokens.length) return null;
	const nums = tokens.filter((t) => /^\d{1,10}$/.test(t)).map(Number);
	const [rows] = await conn.query(
		`SELECT o.id, o.reference, o.total, o.currency_iso, o.id_client, o.id_client_org, o.id_contract,
		        (SELECT COALESCE(SUM(m.amount), 0) FROM ${T.ops} m WHERE m.entity = 'order' AND m.id_entity = o.id AND m.type = 'receipt' AND m.status = 'posted') AS paid
		   FROM \`${P}orders\` o
		  WHERE o.deleted_at IS NULL AND o.is_canceled = 0 AND o.id_organization = ? AND o.currency_iso = ?
		    AND (o.reference IN (?) OR o.external_number IN (?)${nums.length ? " OR o.id IN (?)" : ""})
		  LIMIT 5`,
		[l.id_organization, l.currency, tokens, tokens, ...(nums.length ? [nums] : [])]
	);
	// Одне замовлення, і платіж не більший за неоплачений залишок
	const fit = rows.filter((o) => money.D(o.total).minus(o.paid).gte(absAmt(l)));
	return fit.length === 1 ? fit[0] : null;
}

function ruleMatches(rule, l) {
	if (rule.id_organization && Number(rule.id_organization) !== Number(l.id_organization)) return false;
	if (rule.direction === "in" && !isIn(l)) return false;
	if (rule.direction === "out" && isIn(l)) return false;
	const a = absAmt(l);
	if (rule.amount_min !== null && a.lt(rule.amount_min)) return false;
	if (rule.amount_max !== null && a.gt(rule.amount_max)) return false;
	const has = (hay, needles) => {
		const h = String(hay || "").toLowerCase();
		return String(needles)
			.split("|")
			.map((x) => x.trim().toLowerCase())
			.filter(Boolean)
			.some((n) => h.includes(n));
	};
	if (rule.purpose_contains && !has(l.purpose, rule.purpose_contains)) return false;
	if (rule.counterparty_contains && !has(l.counterparty_name, rule.counterparty_contains)) return false;
	if (rule.counterparty_code && ![norm(l.counterparty_code), norm(l.counterparty_account)].includes(norm(rule.counterparty_code))) return false;
	return !!(rule.purpose_contains || rule.counterparty_contains || rule.counterparty_code || rule.amount_min !== null || rule.amount_max !== null);
}

/** Контрагент рядка: запам'ятований (рахунок → код), інакше код = ідентифікатор клієнта / податковий номер постачальника */
async function findParty(conn, l) {
	const keys = [l.counterparty_account ? "iban:" + norm(l.counterparty_account) : null, l.counterparty_code ? "code:" + norm(l.counterparty_code) : null].filter(Boolean);
	if (keys.length) {
		const [[k]] = await conn.query(`SELECT party_type, id_party, id_cashflow_item FROM ${T.links} WHERE link_key IN (?) ORDER BY link_key LIKE 'iban:%' DESC LIMIT 1`, [keys]);
		if (k) return { type: k.party_type, id: Number(k.id_party), item: k.id_cashflow_item };
	}
	const code = norm(l.counterparty_code);
	if (code.length >= 5) {
		const [cl] = await conn.query(`SELECT DISTINCT i.id_client FROM \`${P}clients_identifiers\` i JOIN \`${P}clients\` c ON c.id = i.id_client WHERE i.value_normalized = ? AND c.deleted_at IS NULL LIMIT 2`, [code]);
		if (cl.length === 1) return { type: "client", id: Number(cl[0].id_client) };
		const [sp] = await conn.query(`SELECT id FROM \`${P}products_suppliers\` WHERE REPLACE(REPLACE(UPPER(tax_number), ' ', ''), '-', '') = ? AND deleted_at IS NULL LIMIT 2`, [code]);
		if (sp.length === 1) return { type: "supplier", id: Number(sp[0].id) };
	}
	return null;
}

/** Обробити рядок автоматично; повертає спосіб або null */
/** Рахунок-джерело виплати: діючий, тієї ж організації й валюти, що й рядок виписки */
async function payoutAccount(conn, id, l) {
	const [[a]] = await conn.query(`SELECT id, id_organization, currency, active, fee_percent, fee_fixed FROM ${T.acc} WHERE id = ?`, [id]);
	return a && a.active && Number(a.id_organization) === Number(l.id_organization) && a.currency === l.currency && Number(a.id) !== Number(l.id_account) ? a : null;
}
async function processLine(l, rules) {
	const conn = await pool.getConnection();
	let how = null;
	const created = [];
	try {
		await conn.beginTransaction();
		const [[fresh]] = await conn.query(`SELECT status FROM ${T.ln} WHERE id = ? FOR UPDATE`, [l.id]);
		if (!fresh || fresh.status !== "new") {
			await conn.rollback();
			return null;
		}
		// Платіжна інструкція, яку виконано цим рядком (controllers/finance/payments.js)
		const payments = require("./payments");
		const pay = await payments.findForLine(conn, l);
		// 1. Наявна операція
		const ex = await findExisting(conn, l);
		if (ex.length) {
			const op = ex[0];
			if (pay) await payments.executed(conn, pay.id, op.id, l.line_date);
			if (!op.id_account) await conn.query(`UPDATE ${T.ops} SET id_account = ?, date_edit = NOW() WHERE id = ?`, [l.id_account, op.id]);
			await link(conn, l.id, op.id, false);
			how = "existing";
		}
		if (!how && pay) {
			const r = await createOp(conn, l, { amount: absAmt(l).toString(), ...payments.opFields(pay), description: pay.purpose });
			await payments.executed(conn, pay.id, r.id, l.line_date);
			created.push(r.id);
			how = "payment";
		}
		// 2. Замовлення в призначенні
		if (!how) {
			const o = await findOrder(conn, l);
			if (o) {
				const r = await createOp(conn, l, { amount: absAmt(l).toString(), entity: "order", id_entity: o.id, id_client: o.id_client || null, id_contract: o.id_contract || null, item_code: "sales" });
				created.push(r.id);
				how = "order";
			}
		}
		// 3. Правила
		if (!how) {
			const rule = rules.find((r) => ruleMatches(r, l));
			// Виплата платіжної системи: переміщення з її рахунку на банківський; комісія — з призначення, якщо рахунок її не рахує сам
			const from = rule && rule.id_account_from && isIn(l) ? await payoutAccount(conn, rule.id_account_from, l) : null;
			if (from) {
				const fees = require("./fees");
				const m = require("./money");
				const base = { id_organization: l.id_organization, op_date: String(l.line_date).slice(0, 10) + " 12:00:00", currency: l.currency, id_account: from.id, source: "bank", description: l.purpose || null, id_user: null };
				const ref = (n) => `${l.id}:${n}:${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
				const t = await m.insertSystem(conn, { ...base, type: "transfer", amount: absAmt(l).toString(), id_account_to: l.id_account, amount_to: absAmt(l).toFixed(4), currency_to: l.currency, item_code: "transfer", source_ref: ref("payout") });
				await link(conn, l.id, t.id, true);
				created.push(t.id);
				const fee = fees.hasFee(from) ? null : fees.feeFromPurpose(l.purpose);
				if (fee) {
					const f = await m.insertSystem(conn, { ...base, type: "fee", amount: fee.toString(), item_code: "acquiring", source_ref: ref("fee") });
					await link(conn, l.id, f.id, true);
					created.push(f.id);
				}
				await conn.query(`UPDATE ${T.rules} SET hits = hits + 1 WHERE id = ?`, [rule.id]);
				await conn.query(`UPDATE ${T.ln} SET id_rule = ? WHERE id = ?`, [rule.id, l.id]);
				how = "rule";
			} else if (rule) {
				const r = await createOp(conn, l, {
					amount: absAmt(l).toString(),
					type: rule.op_type || null,
					id_cashflow_item: rule.id_cashflow_item || null,
					id_client: rule.party_type === "client" ? rule.id_party : null,
					id_supplier: rule.party_type === "supplier" ? rule.id_party : null,
				});
				created.push(r.id);
				await conn.query(`UPDATE ${T.rules} SET hits = hits + 1 WHERE id = ?`, [rule.id]);
				await conn.query(`UPDATE ${T.ln} SET id_rule = ? WHERE id = ?`, [rule.id, l.id]);
				how = "rule";
			}
		}
		// 4. Відомий контрагент
		if (!how) {
			const p = await findParty(conn, l);
			if (p) {
				const r = await createOp(conn, l, {
					amount: absAmt(l).toString(),
					id_client: p.type === "client" ? p.id : null,
					id_supplier: p.type === "supplier" ? p.id : null,
					id_cashflow_item: p.item || null,
					item_code: p.item ? null : p.type === "client" ? (isIn(l) ? "sales" : "refunds") : isIn(l) ? "other_in" : "suppliers",
				});
				created.push(r.id);
				how = "party";
			}
		}
		if (how) await conn.query(`UPDATE ${T.ln} SET status = 'matched', matched_by = ?, date_edit = NOW() WHERE id = ?`, [how, l.id]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	await syncSettlements(created);
	return how;
}

async function link(conn, idLine, idOp, created) {
	await conn.query(`INSERT INTO ${T.lo} (id_line, id_operation, created) VALUES (?, ?, ?)`, [idLine, idOp, created ? 1 : 0]);
}

/** Операція з рядка виписки (у транзакції), прив'язана до рядка */
async function createOp(conn, l, p) {
	const inflow = isIn(l);
	const type = p.type && ["receipt", "payment", "fee"].includes(p.type) ? (inflow ? "receipt" : p.type === "receipt" ? "payment" : p.type) : inflow ? "receipt" : "payment";
	const r = await require("./money").insertSystem(conn, {
		id_organization: l.id_organization,
		type,
		op_date: String(l.line_date).slice(0, 10) + " 12:00:00",
		id_account: l.id_account,
		amount: p.amount,
		currency: l.currency,
		id_cashflow_item: p.id_cashflow_item || null,
		item_code: p.id_cashflow_item ? null : p.item_code || (type === "fee" ? "bank_fees" : null),
		id_client: p.id_client || null,
		id_supplier: p.id_supplier || null,
		id_contract: p.id_contract || null,
		counterparty: l.counterparty_name ? String(l.counterparty_name).slice(0, 255) : null,
		entity: p.entity || null,
		id_entity: p.id_entity || null,
		source: "bank",
		// Унікальний і після скасування обробки (анульована операція лишається з попереднім ключем)
		source_ref: `${l.id}:${p.n || 1}:${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`,
		description: (p.description || l.purpose || "").slice(0, 1000) || null,
		id_user: p.id_user || null,
	});
	await link(conn, l.id, r.id, true);
	return r;
}

async function syncSettlements(ids) {
	for (const id of ids || []) await require("./settlements").syncMoneyOpNow(id);
}

/* ═══ Ручна обробка ═══ */
async function lineFor(req, id, conn = pool, lock = false) {
	const [[l]] = await conn.query(`SELECT l.*, a.id_organization, a.name AS account_name FROM ${T.ln} l JOIN ${T.acc} a ON a.id = l.id_account WHERE l.id = ?${lock ? " FOR UPDATE" : ""}`, [id]);
	if (!l) throw httpErr(404, "bank.e.not_found");
	assertOrg(req, l.id_organization);
	scope.assert(req, "accounts", l.id_account);
	return l;
}

/** Кандидати для ручного зіставлення: та сама сума (спершу) і найближчі за датою */
async function candidates(req, id) {
	const l = await lineFor(req, id);
	const exact = await findExisting(pool, l);
	const near = await findExisting(pool, l, { exact: false });
	const ids = [...new Set([...exact, ...near].map((x) => x.id))].slice(0, 20);
	if (!ids.length) return { rows: [] };
	const [rows] = await pool.query(
		`SELECT o.id, o.number, o.type, DATE_FORMAT(o.op_date, '%Y-%m-%d') AS op_date, o.amount, o.currency, o.id_account, o.counterparty, o.description, o.entity, o.id_entity,
		        c.display_name AS client, s.name AS supplier, ord.reference AS order_reference
		   FROM ${T.ops} o LEFT JOIN \`${P}clients\` c ON c.id = o.id_client LEFT JOIN \`${P}products_suppliers\` s ON s.id = o.id_supplier
		   LEFT JOIN \`${P}orders\` ord ON o.entity = 'order' AND ord.id = o.id_entity
		  WHERE o.id IN (?)`,
		[ids]
	);
	const order = new Map(ids.map((x, i) => [x, i]));
	return { rows: rows.sort((a, b) => order.get(a.id) - order.get(b.id)).map((r) => ({ ...r, id: Number(r.id), amount: money.D(r.amount).toFixed(money.decimalsOf(r.currency)), exact: money.D(r.amount).eq(absAmt(l)) })) };
}

/**
 * Обробити рядок вручну:
 *   link   — ids наявних операцій (сума збігатися не мусить — розбіжність видно; рахунок проставиться);
 *   create — parts [{ amount, type?, id_cashflow_item, party_type, id_party, id_contract, id_order, description }],
 *            сума частин = сумі рядка; remember — запам'ятати контрагента першої частини за рахунком / кодом рядка;
 *   ignore — пропустити (не рух грошей, внутрішнє тощо).
 */
async function manual(req, id, b) {
	const idUser = req.user.userId || req.user.id;
	const conn = await pool.getConnection();
	const created = [];
	try {
		await conn.beginTransaction();
		const l = await lineFor(req, id, conn, true);
		if (l.status !== "new") throw httpErr(409, "bank.e.processed");
		if (b.action === "ignore") {
			await conn.query(`UPDATE ${T.ln} SET status = 'ignored', matched_by = 'manual', id_user = ?, date_edit = NOW() WHERE id = ?`, [idUser, id]);
		} else if (b.action === "link") {
			const ids = [...new Set((b.ids || []).map(Number).filter((x) => x > 0))].slice(0, 50);
			if (!ids.length) throw httpErr(400, "bank.e.choose");
			const [ops] = await conn.query(`SELECT id, id_organization, id_account, currency, status FROM ${T.ops} WHERE id IN (?) FOR UPDATE`, [ids]);
			if (ops.length !== ids.length || ops.some((o) => o.status !== "posted" || o.id_organization !== l.id_organization || o.currency !== l.currency || (o.id_account && o.id_account !== l.id_account)))
				throw httpErr(400, "bank.e.link_mismatch");
			for (const o of ops) {
				const [[taken]] = await conn.query(`SELECT id_line FROM ${T.lo} WHERE id_operation = ?`, [o.id]);
				if (taken) throw httpErr(409, "bank.e.taken");
				if (!o.id_account) await conn.query(`UPDATE ${T.ops} SET id_account = ?, date_edit = NOW() WHERE id = ?`, [l.id_account, o.id]);
				await link(conn, id, o.id, false);
			}
			await conn.query(`UPDATE ${T.ln} SET status = 'matched', matched_by = 'manual', id_user = ?, date_edit = NOW() WHERE id = ?`, [idUser, id]);
		} else if (b.action === "create") {
			const parts = (b.parts || []).slice(0, 50);
			if (!parts.length) throw httpErr(400, "bank.e.choose");
			let sum = money.D(0);
			const dp = money.decimalsOf(l.currency);
			let n = 0;
			for (const p of parts) {
				let amt;
				try {
					amt = money.D(p.amount).round(dp);
				} catch (e) {
					throw httpErr(400, "bank.e.amount");
				}
				if (amt.sign() <= 0) throw httpErr(400, "bank.e.amount");
				sum = sum.plus(amt);
				let entity = null;
				let idEntity = null;
				let idClient = p.party_type === "client" ? Number(p.id_party) || null : null;
				let idContract = Number(p.id_contract) || null;
				if (Number(p.id_order)) {
					const [[o]] = await conn.query(`SELECT id, id_organization, id_client, id_client_org, id_contract, currency_iso FROM \`${P}orders\` WHERE id = ? AND deleted_at IS NULL`, [Number(p.id_order)]);
					if (!o || o.id_organization !== l.id_organization || o.currency_iso !== l.currency) throw httpErr(400, "bank.e.order");
					entity = "order";
					idEntity = o.id;
					idClient = idClient || o.id_client;
					idContract = idContract || o.id_contract || null;
				}
				if (idContract) {
					const [[c]] = await conn.query(`SELECT id_organization FROM \`${P}contracts\` WHERE id = ?`, [idContract]);
					if (!c || c.id_organization !== l.id_organization) throw httpErr(400, "bank.e.contract");
				}
				const r = await createOp(conn, l, {
					n: ++n,
					amount: amt.toString(),
					type: p.type || null,
					id_cashflow_item: Number(p.id_cashflow_item) || null,
					id_client: idClient,
					id_supplier: p.party_type === "supplier" ? Number(p.id_party) || null : null,
					id_contract: idContract,
					entity,
					id_entity: idEntity,
					description: p.description ? String(p.description) : null,
					id_user: idUser,
				});
				created.push(r.id);
			}
			if (!sum.eq(absAmt(l))) throw httpErr(400, "bank.e.split_sum", { sum: sum.toFixed(dp), line: absAmt(l).toFixed(dp) });
			// Запам'ятати контрагента: наступні рядки з цього рахунку / коду обробляться автоматично
			const first = parts[0];
			if (b.remember && first && ["client", "supplier"].includes(first.party_type) && Number(first.id_party)) {
				const keys = [l.counterparty_account ? "iban:" + norm(l.counterparty_account) : null, l.counterparty_code ? "code:" + norm(l.counterparty_code) : null].filter(Boolean);
				for (const k of keys)
					await conn.query(
						`INSERT INTO ${T.links} (link_key, party_type, id_party, id_cashflow_item, id_user, date_add) VALUES (?, ?, ?, ?, ?, NOW())
						 ON DUPLICATE KEY UPDATE party_type = VALUES(party_type), id_party = VALUES(id_party), id_cashflow_item = VALUES(id_cashflow_item), id_user = VALUES(id_user)`,
						[k, first.party_type, Number(first.id_party), Number(first.id_cashflow_item) || null, idUser]
					);
			}
			await conn.query(`UPDATE ${T.ln} SET status = 'matched', matched_by = 'manual', id_user = ?, date_edit = NOW() WHERE id = ?`, [idUser, id]);
		} else throw httpErr(400, "bank.e.choose");
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	await syncSettlements(created);
	return { ok: true };
}

/** Скасувати обробку: створені операції анулюються, зіставлені — відв'язуються; рядок знову "новий" */
async function undo(req, id) {
	await require("./payments").ready();
	const conn = await pool.getConnection();
	let voided = [];
	try {
		await conn.beginTransaction();
		const l = await lineFor(req, id, conn, true);
		if (l.status === "new") throw httpErr(409, "bank.e.not_processed");
		const [links] = await conn.query(`SELECT id_operation, created FROM ${T.lo} WHERE id_line = ?`, [id]);
		voided = links.filter((x) => x.created).map((x) => Number(x.id_operation));
		if (voided.length) await conn.query(`UPDATE ${T.ops} SET status = 'void', void_reason = 'bank line undone', date_edit = NOW() WHERE id IN (?)`, [voided]);
		await require("./payments").unexecute(conn, voided);
		await conn.query(`DELETE FROM ${T.lo} WHERE id_line = ?`, [id]);
		await conn.query(`UPDATE ${T.ln} SET status = 'new', matched_by = NULL, id_rule = NULL, id_user = NULL, date_edit = NOW() WHERE id = ?`, [id]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	await syncSettlements(voided);
	return { ok: true };
}

/* ═══ Списки ═══ */
async function statements(req, f = {}) {
	await ready();
	const oc = orgClause(req, "s.id_organization");
	const ac = scope.clause(req, "accounts", "s.id_account");
	const where = [`1 = 1${oc.sql}${ac.sql}`];
	const params = [...oc.params, ...ac.params];
	if (f.id_account) (where.push("s.id_account = ?"), params.push(Number(f.id_account)));
	const [rows] = await pool.query(
		`SELECT s.*, a.name AS account, a.currency, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name,
		        (SELECT COUNT(*) FROM ${T.ln} l WHERE l.id_statement = s.id AND l.status = 'new') AS lines_open
		   FROM ${T.st} s JOIN ${T.acc} a ON a.id = s.id_account LEFT JOIN \`${P}users\` u ON u.id = s.id_user
		  WHERE ${where.join(" AND ")} ORDER BY s.id DESC LIMIT 100`,
		params
	);
	// Звірка: залишок рахунку в системі на кінець періоду виписки
	const money_ = require("./money");
	const out = [];
	for (const s of rows) {
		let system = null;
		if (s.closing_balance !== null && s.period_to) {
			const b = await money_.balances([Number(s.id_account)], String(s.period_to).slice(0, 10));
			system = b.get(Number(s.id_account));
		}
		const dp = money.decimalsOf(s.currency);
		out.push({
			...s,
			id: Number(s.id),
			lines_open: Number(s.lines_open),
			opening_balance: s.opening_balance === null ? null : money.D(s.opening_balance).toFixed(dp),
			closing_balance: s.closing_balance === null ? null : money.D(s.closing_balance).toFixed(dp),
			system_balance: system ? system.toFixed(dp) : null,
			difference: system && s.closing_balance !== null ? money.D(s.closing_balance).minus(system).toFixed(dp) : null,
		});
	}
	return { rows: out };
}

async function lines(req, f = {}) {
	await ready();
	const oc = orgClause(req, "a.id_organization");
	const ac = scope.clause(req, "accounts", "a.id");
	const where = [`1 = 1${oc.sql}${ac.sql}`];
	const params = [...oc.params, ...ac.params];
	const add = (sql, ...p) => (where.push(sql), params.push(...p));
	if (f.id_statement) add("l.id_statement = ?", Number(f.id_statement));
	if (f.id_account) add("l.id_account = ?", Number(f.id_account));
	if (["new", "matched", "ignored"].includes(f.status)) add("l.status = ?", f.status);
	if (f.direction === "in") add("l.amount > 0");
	if (f.direction === "out") add("l.amount < 0");
	const q = String(f.q || "").trim().slice(0, 64);
	if (q) {
		const like = "%" + q.replace(/[%_\\]/g, "\\$&") + "%";
		add("(l.purpose LIKE ? OR l.counterparty_name LIKE ? OR l.counterparty_code LIKE ? OR l.counterparty_account LIKE ?)", like, like, like, like);
	}
	const limit = Math.max(1, Math.min(200, parseInt(f.limit, 10) || 100));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.ln} l JOIN ${T.acc} a ON a.id = l.id_account WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(
		`SELECT l.id, l.id_statement, l.id_account, a.name AS account, DATE_FORMAT(l.line_date, '%Y-%m-%d') AS line_date, l.amount, l.currency, l.counterparty_name, l.counterparty_account, l.counterparty_code,
		        l.purpose, l.bank_ref, l.status, l.matched_by, r.name AS rule_name
		   FROM ${T.ln} l JOIN ${T.acc} a ON a.id = l.id_account LEFT JOIN ${T.rules} r ON r.id = l.id_rule
		  WHERE ${where.join(" AND ")} ORDER BY l.line_date DESC, l.id DESC LIMIT ? OFFSET ?`,
		[...params, limit, (page - 1) * limit]
	);
	const ids = rows.map((r) => r.id);
	const opsBy = new Map();
	if (ids.length) {
		const [ops] = await pool.query(
			`SELECT x.id_line, x.created, o.id, o.number, o.type, o.amount, o.status, o.entity, o.id_entity, i.name AS item, c.display_name AS client, s.name AS supplier, ord.reference AS order_reference
			   FROM ${T.lo} x JOIN ${T.ops} o ON o.id = x.id_operation LEFT JOIN \`${P}money_cashflow_items\` i ON i.id = o.id_cashflow_item
			   LEFT JOIN \`${P}clients\` c ON c.id = o.id_client LEFT JOIN \`${P}products_suppliers\` s ON s.id = o.id_supplier
			   LEFT JOIN \`${P}orders\` ord ON o.entity = 'order' AND ord.id = o.id_entity
			  WHERE x.id_line IN (?) ORDER BY o.id`,
			[ids]
		);
		for (const o of ops) {
			const list = opsBy.get(Number(o.id_line)) || [];
			list.push({ id: Number(o.id), number: o.number, type: o.type, amount: money.D(o.amount).toString(), status: o.status, created: !!o.created, item: o.item, party: o.client || o.supplier || null, entity: o.entity, id_entity: o.id_entity, order_reference: o.order_reference });
			opsBy.set(Number(o.id_line), list);
		}
	}
	const [[open]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.ln} l JOIN ${T.acc} a ON a.id = l.id_account WHERE l.status = 'new'${oc.sql}${ac.sql}`, [...oc.params, ...ac.params]);
	return {
		total: Number(n),
		page,
		limit,
		open: Number(open.n),
		rows: rows.map((r) => ({ ...r, id: Number(r.id), amount: money.D(r.amount).toFixed(money.decimalsOf(r.currency)), operations: opsBy.get(Number(r.id)) || [] })),
	};
}

/** Видалити виписку: лише якщо жоден її рядок не оброблено (інакше — скасувати обробку рядків) */
async function removeStatement(req, id) {
	const [[s]] = await pool.query(`SELECT id, id_organization, id_account, format, period_from FROM ${T.st} WHERE id = ?`, [id]);
	if (!s) throw httpErr(404, "bank.e.not_found");
	assertOrg(req, s.id_organization);
	scope.assert(req, "accounts", s.id_account);
	const [[used]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.ln} WHERE id_statement = ? AND status <> 'new'`, [id]);
	if (Number(used.n)) throw httpErr(409, "bank.e.statement_used");
	await pool.query(`DELETE FROM ${T.st} WHERE id = ?`, [id]);
	if (String(s.format).startsWith("api_") && s.period_from) await require("./bank-api").rewind(s.id_account, String(s.period_from).slice(0, 10));
	return { ok: true };
}

/* ═══ Правила ═══ */
async function rules() {
	await ready();
	const [rows] = await pool.query(
		`SELECT r.*, i.name AS item, o.name_short AS organization, COALESCE(c.display_name, s.name) AS party
		   FROM ${T.rules} r LEFT JOIN \`${P}money_cashflow_items\` i ON i.id = r.id_cashflow_item LEFT JOIN \`${P}organizations\` o ON o.id = r.id_organization
		   LEFT JOIN \`${P}clients\` c ON r.party_type = 'client' AND c.id = r.id_party LEFT JOIN \`${P}products_suppliers\` s ON r.party_type = 'supplier' AND s.id = r.id_party
		  ORDER BY r.sort_order, r.id`
	);
	return rows.map((r) => ({ ...r, id: Number(r.id), active: !!r.active, amount_min: r.amount_min === null ? null : money.D(r.amount_min).toString(), amount_max: r.amount_max === null ? null : money.D(r.amount_max).toString() }));
}

async function saveRule(id, b) {
	await ready();
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "bank.e.name");
	const dec = (v) => {
		if (v === null || v === undefined || v === "") return null;
		try {
			const d = money.D(v);
			if (d.sign() < 0) throw new Error();
			return d.toFixed(4);
		} catch (e) {
			throw httpErr(400, "bank.e.amount");
		}
	};
	const row = {
		id_organization: Number(b.id_organization) || null,
		name,
		direction: ["in", "out", "any"].includes(b.direction) ? b.direction : "any",
		purpose_contains: String(b.purpose_contains || "").trim().slice(0, 255) || null,
		counterparty_contains: String(b.counterparty_contains || "").trim().slice(0, 255) || null,
		counterparty_code: String(b.counterparty_code || "").trim().slice(0, 64) || null,
		amount_min: dec(b.amount_min),
		amount_max: dec(b.amount_max),
		op_type: ["receipt", "payment", "fee"].includes(b.op_type) ? b.op_type : null,
		id_account_from: Number(b.id_account_from) || null,
		id_cashflow_item: Number(b.id_cashflow_item) || null,
		party_type: ["client", "supplier"].includes(b.party_type) && Number(b.id_party) ? b.party_type : null,
		id_party: ["client", "supplier"].includes(b.party_type) ? Number(b.id_party) || null : null,
		active: b.active === false ? 0 : 1,
		sort_order: Math.max(0, Math.min(9999, parseInt(b.sort_order, 10) || 0)),
	};
	if (!row.purpose_contains && !row.counterparty_contains && !row.counterparty_code && row.amount_min === null && row.amount_max === null) throw httpErr(400, "bank.e.rule_empty");
	if (id) {
		const [r] = await pool.query(`UPDATE ${T.rules} SET ?, date_edit = NOW() WHERE id = ?`, [row, id]);
		if (!r.affectedRows) throw httpErr(404, "bank.e.not_found");
	} else {
		const [r] = await pool.query(`INSERT INTO ${T.rules} SET ?, date_add = NOW(), date_edit = NOW()`, [row]);
		id = r.insertId;
	}
	return { id };
}

async function removeRule(id) {
	await pool.query(`DELETE FROM ${T.rules} WHERE id = ?`, [id]);
	return { ok: true };
}

/** Пошук замовлень для розподілу платежу: номер / зовнішній номер / id, організація й валюта рядка */
async function orders(req, idLine, q) {
	const l = await lineFor(req, idLine);
	const s = String(q || "").trim().slice(0, 40);
	if (!s) return { rows: [] };
	const like = "%" + s.replace(/[%_\\]/g, "\\$&") + "%";
	const [rows] = await pool.query(
		`SELECT o.id, o.reference, o.total, o.currency_iso, o.id_client, COALESCE(co.display_name, c.display_name) AS client, DATE_FORMAT(o.date_add, '%Y-%m-%d') AS date_add,
		        (SELECT COALESCE(SUM(m.amount), 0) FROM ${T.ops} m WHERE m.entity = 'order' AND m.id_entity = o.id AND m.type = 'receipt' AND m.status = 'posted') AS paid
		   FROM \`${P}orders\` o LEFT JOIN \`${P}clients\` c ON c.id = o.id_client LEFT JOIN \`${P}clients\` co ON co.id = o.id_client_org
		  WHERE o.deleted_at IS NULL AND o.id_organization = ? AND o.currency_iso = ? AND (o.reference LIKE ? OR o.external_number LIKE ? OR o.id = ?)
		  ORDER BY o.id DESC LIMIT 15`,
		[l.id_organization, l.currency, like, like, /^\d+$/.test(s) ? Number(s) : 0]
	);
	const dp = money.decimalsOf(l.currency);
	return { rows: rows.map((o) => ({ id: Number(o.id), reference: o.reference, client: o.client, date: o.date_add, total: money.D(o.total).toFixed(dp), unpaid: money.max(money.D(o.total).minus(o.paid), 0).toFixed(dp) })) };
}

/** Запустити автоматичну обробку для всіх нових рядків (після зміни правил / прив'язок) */
async function reprocess(req) {
	const oc = orgClause(req, "a.id_organization");
	const ac = scope.clause(req, "accounts", "a.id");
	const [rows] = await pool.query(`SELECT l.id FROM ${T.ln} l JOIN ${T.acc} a ON a.id = l.id_account WHERE l.status = 'new'${oc.sql}${ac.sql} LIMIT 5000`, [...oc.params, ...ac.params]);
	if (!rows.length) return { existing: 0, order: 0, rule: 0, party: 0, left: 0 };
	return autoProcess({ ids: rows.map((r) => Number(r.id)) });
}

const formats = (lang) => parsers.extraFormats(lang);

module.exports = { MAX_FILE, ready, formats, preview, importFile, importApi, sameLine, autoProcess, reprocess, candidates, orders, manual, undo, statements, lines, removeStatement, rules, saveRule, removeRule, profileOf, accountOf };
