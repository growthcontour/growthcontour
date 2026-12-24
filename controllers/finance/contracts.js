"use strict";

/**
 * Договори (етап F4 обліку) — з клієнтами й постачальниками.
 *
 * Договір (<prefix>contracts): наша організація, контрагент (клієнт або постачальник), вид, статус, валюта,
 * сума / ліміт обсягу, кредитний ліміт (перевірка — F5 "Взаєморозрахунки"), умови оплати (передоплата,
 * відстрочка N днів, частково з % передоплати, за графіком), строки (підписано, діє з / до, автопродовження,
 * за скільки днів нагадати), відповідальний, угода, з якої укладено.
 * Основний договір контрагента (is_default) — один на організацію × контрагента × вид × валюту:
 * він підставляється в нові замовлення цього клієнта (autoForOrder).
 * Графік (<prefix>contracts_schedule) — платежі, поставки, етапи з датами (план для платіжного календаря F8).
 * Файли (<prefix>contracts_files) — скан, додаткові угоди, специфікації; сховище storage/contracts (поза public).
 * Зв'язки: orders.id_contract, deals.id_contract, money_operations.id_contract (оплати замовлення — договір замовлення).
 *
 * Погодження: якщо для договорів є маршрут, чернетка стає чинною лише після погодження, а умови чинного договору (KEY)
 * змінюються тільки додатковою угодою. Додаткові угоди, штрафні умови, претензії — contract-terms.js.
 *
 * Щоденно (daily): нагадування відповідальному про закінчення договору (за notice_days) і про пункти графіка
 * (за 3 дні); автопродовження (date_end + renew_months); прострочені без продовження — статус closed.
 *
 * Право finance.contracts: view / add / edit / delete. Обмеження організацій (F1.3) діє.
 */
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const i18n = require("../../config/i18n/i18n");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	c: `\`${P}contracts\``,
	files: `\`${P}contracts_files\``,
	sched: `\`${P}contracts_schedule\``,
	org: `\`${P}organizations\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const LOCALE = process.env.APP_LOCALE || "uk";
const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});

const KINDS = ["sale", "purchase", "service", "agency", "loan", "lease", "other"];
const STATUSES = ["draft", "active", "suspended", "closed", "terminated"];
const TERMS = ["prepay", "postpay", "partial", "schedule"];
const SCHED_KINDS = ["payment", "delivery", "other"];
const CUR_RE = /^[A-Z]{3}$/;
/** Умови, що погоджуються; у чинному договорі з маршрутом погодження — лише через додаткову угоду */
const KEY = ["number", "kind", "id_client", "id_supplier", "currency", "amount_total", "credit_limit", "payment_terms", "payment_days", "prepay_percent", "date_start", "date_end", "auto_renew"];
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
const dateOrNull = (d) => (isDate(d) ? d : null);

const STORAGE = path.join(__dirname, "..", "..", "storage", "contracts");
const TMP = path.join(STORAGE, "tmp");
const MAX_SIZE = 25 * 1024 * 1024;
const ensureDirs = () => fsp.mkdir(TMP, { recursive: true, mode: 0o750 });

/* ═══ Право ═══ */
const PAGE = "finance.contracts";
const PAGE_NAMES = { en: "Contracts", uk: "Договори", de: "Verträge", es: "Contratos", fr: "Contrats", it: "Contratti", pl: "Umowy", nl: "Contracten", pt: "Contratos", ja: "契約", ko: "계약", zh: "合同" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./money").ready(); // розділ "Фінанси"
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'finance'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 3)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
			logging.info({ module: "contracts" }, `permission page ${PAGE} created`);
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

/* ═══ Доступ до організацій ═══ */
const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function orgClause(req, col) {
	const a = allowedOf(req);
	if (!a) return { sql: "", params: [] };
	return a.length ? { sql: ` AND ${col} IN (?)`, params: [a] } : { sql: " AND 1 = 0", params: [] };
}
/** Умова видимості договорів (alias таблиці договорів) або null */
function scope(req, alias) {
	const a = allowedOf(req);
	return a ? (a.length ? { sql: `${alias}.id_organization IN (?)`, params: [a] } : { sql: "1 = 0", params: [] }) : null;
}
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "contracts.e.forbidden");
}

/* ═══ Список і картка ═══ */
const COLS = `c.*, o.name_short AS organization, cl.display_name AS client, s.name AS supplier,
	NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name, d.title AS deal_title, d.deal_number`;
const FROM = `FROM ${T.c} c JOIN ${T.org} o ON o.id = c.id_organization
	LEFT JOIN \`${P}clients\` cl ON cl.id = c.id_client LEFT JOIN \`${P}products_suppliers\` s ON s.id = c.id_supplier
	LEFT JOIN \`${P}users\` u ON u.id = c.id_user LEFT JOIN \`${P}deals\` d ON d.id = c.id_deal`;
const dec = (v, cur) => (v === null || v === undefined ? null : money.D(v).toFixed(money.decimalsOf(cur)));
const row = (r) => ({
	...r,
	id: Number(r.id),
	is_default: !!r.is_default,
	auto_renew: !!r.auto_renew,
	amount_total: dec(r.amount_total, r.currency),
	credit_limit: dec(r.credit_limit, r.currency),
	prepay_percent: r.prepay_percent === null ? null : money.D(r.prepay_percent).toString(),
	counterparty: r.client || r.supplier || null,
	counterparty_type: r.id_client ? "client" : r.id_supplier ? "supplier" : null,
	days_left: r.date_end ? Math.round((Date.parse(r.date_end + "T00:00:00Z") - Date.parse(today() + "T00:00:00Z")) / 86400000) : null,
});

function today() {
	const tz = require("../../core/timezone").TZ;
	return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

async function list(req, f = {}) {
	await ready();
	const oc = orgClause(req, "c.id_organization");
	const where = [`1 = 1${oc.sql}`];
	const params = [...oc.params];
	const add = (sql, ...p) => (where.push(sql), params.push(...p));
	if (f.id_organization) add("c.id_organization = ?", Number(f.id_organization));
	if (STATUSES.includes(f.status)) add("c.status = ?", f.status);
	else if (f.status === "current") add("c.status IN ('draft', 'active', 'suspended')");
	if (KINDS.includes(f.kind)) add("c.kind = ?", f.kind);
	if (f.id_client) add("c.id_client = ?", Number(f.id_client));
	if (f.id_supplier) add("c.id_supplier = ?", Number(f.id_supplier));
	if (Number(f.ending_days) > 0) add("c.status = 'active' AND c.date_end IS NOT NULL AND c.date_end <= DATE_ADD(CURDATE(), INTERVAL ? DAY)", Number(f.ending_days));
	const q = String(f.q || "").trim().slice(0, 64);
	if (q) {
		const like = "%" + q.replace(/[%_\\]/g, "\\$&") + "%";
		add("(c.number LIKE ? OR c.title LIKE ? OR cl.display_name LIKE ? OR s.name LIKE ?)", like, like, like, like);
	}
	const limit = Math.max(1, Math.min(200, parseInt(f.limit, 10) || 50));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n ${FROM} WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(`SELECT ${COLS} ${FROM} WHERE ${where.join(" AND ")} ORDER BY c.status = 'active' DESC, c.date_sign DESC, c.id DESC LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]);
	return { total: Number(n), page, limit, rows: rows.map(row) };
}

async function get(req, id) {
	await ready();
	const [[r]] = await pool.query(`SELECT ${COLS} ${FROM} WHERE c.id = ?`, [id]);
	if (!r) throw httpErr(404, "contracts.e.not_found");
	assertOrg(req, r.id_organization);
	const [schedule] = await pool.query(`SELECT id, kind, due_date, amount, description, done, date_done FROM ${T.sched} WHERE id_contract = ? ORDER BY due_date, id`, [id]);
	const [files] = await pool.query(
		`SELECT f.id, f.original_name, f.mime, f.size, f.note, f.date_add, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name
		   FROM ${T.files} f LEFT JOIN \`${P}users\` u ON u.id = f.id_user WHERE f.id_contract = ? ORDER BY f.id`,
		[id]
	);
	return {
		...row(r),
		schedule: schedule.map((s) => ({ ...s, id: Number(s.id), done: !!s.done, amount: dec(s.amount, r.currency) })),
		files: files.map((f) => ({ ...f, id: Number(f.id) })),
		related: await related(id),
		...(await require("./contract-terms").forContract(id)),
	};
}

/** Пов'язане: замовлення, угоди, операції з грошима (останні + кількість і суми) */
async function related(id) {
	const [[o]] = await pool.query(`SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS total FROM \`${P}orders\` WHERE id_contract = ? AND deleted_at IS NULL`, [id]);
	const [orders] = await pool.query(`SELECT id, reference, total, currency_iso, date_add FROM \`${P}orders\` WHERE id_contract = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 20`, [id]);
	const [deals] = await pool.query(`SELECT id, title, deal_number, amount, amount_currency, date_add FROM \`${P}deals\` WHERE id_contract = ? AND active = 1 ORDER BY id DESC LIMIT 20`, [id]);
	const [ops] = await pool.query(
		`SELECT currency, SUM(CASE WHEN type = 'receipt' THEN amount ELSE 0 END) AS inflow, SUM(CASE WHEN type IN ('payment', 'fee') THEN amount ELSE 0 END) AS outflow, COUNT(*) AS n
		   FROM \`${P}money_operations\` WHERE id_contract = ? AND status = 'posted' GROUP BY currency`,
		[id]
	);
	return {
		orders: { count: Number(o.n), rows: orders.map((x) => ({ ...x, id: Number(x.id) })) },
		deals: deals.map((x) => ({ ...x, id: Number(x.id) })),
		money: ops.map((x) => ({ currency: x.currency, n: Number(x.n), inflow: dec(x.inflow, x.currency), outflow: dec(x.outflow, x.currency) })),
	};
}

/* ═══ Збереження ═══ */
function decOrNull(v, field) {
	if (v === null || v === undefined || v === "") return null;
	try {
		const d = money.D(v);
		if (d.sign() < 0) throw new Error();
		return d.toFixed(4);
	} catch (e) {
		throw httpErr(400, "contracts.e.amount", { field });
	}
}

async function save(req, id, b) {
	await ready();
	const idOrg = Number(b.id_organization) || 0;
	const [[org]] = await pool.query(`SELECT id FROM ${T.org} WHERE id = ?`, [idOrg]);
	if (!org) throw httpErr(400, "contracts.e.organization");
	assertOrg(req, idOrg);
	const number = String(b.number || "").trim().slice(0, 64);
	if (!number) throw httpErr(400, "contracts.e.number");
	if (!KINDS.includes(b.kind)) throw httpErr(400, "contracts.e.kind");
	if (!STATUSES.includes(b.status)) throw httpErr(400, "contracts.e.status");
	if (!TERMS.includes(b.payment_terms)) throw httpErr(400, "contracts.e.terms");
	const currency = String(b.currency || "").toUpperCase();
	if (!CUR_RE.test(currency)) throw httpErr(400, "contracts.e.currency");
	const idClient = Number(b.id_client) || null;
	const idSupplier = idClient ? null : Number(b.id_supplier) || null;
	if (!idClient && !idSupplier) throw httpErr(400, "contracts.e.counterparty");
	if (idClient) {
		const [[c]] = await pool.query(`SELECT id FROM \`${P}clients\` WHERE id = ? AND deleted_at IS NULL`, [idClient]);
		if (!c) throw httpErr(400, "contracts.e.counterparty");
	} else {
		const [[s]] = await pool.query(`SELECT id FROM \`${P}products_suppliers\` WHERE id = ? AND deleted_at IS NULL`, [idSupplier]);
		if (!s) throw httpErr(400, "contracts.e.counterparty");
	}
	const dateStart = dateOrNull(b.date_start);
	const dateEnd = dateOrNull(b.date_end);
	if (dateStart && dateEnd && dateEnd < dateStart) throw httpErr(400, "contracts.e.dates");
	const prepay = b.payment_terms === "partial" ? decOrNull(b.prepay_percent, "prepay_percent") : null;
	if (prepay !== null && money.D(prepay).gt(100)) throw httpErr(400, "contracts.e.percent");
	const data = {
		id_organization: idOrg,
		number,
		title: String(b.title || "").trim().slice(0, 255) || null,
		kind: b.kind,
		status: b.status,
		id_client: idClient,
		id_supplier: idSupplier,
		currency,
		amount_total: decOrNull(b.amount_total, "amount_total"),
		credit_limit: decOrNull(b.credit_limit, "credit_limit"),
		payment_terms: b.payment_terms,
		payment_days: ["postpay", "partial"].includes(b.payment_terms) ? Math.max(0, Math.min(3650, parseInt(b.payment_days, 10) || 0)) : null,
		prepay_percent: prepay,
		date_sign: dateOrNull(b.date_sign),
		date_start: dateStart,
		date_end: dateEnd,
		auto_renew: b.auto_renew && dateEnd ? 1 : 0,
		renew_months: Math.max(1, Math.min(120, parseInt(b.renew_months, 10) || 12)),
		notice_days: Math.max(0, Math.min(365, parseInt(b.notice_days, 10) || 0)),
		id_user: Number(b.id_user) || null,
		id_deal: Number(b.id_deal) || null,
		note: String(b.note || "").trim().slice(0, 5000) || null,
	};
	const [[dup]] = await pool.query(`SELECT id FROM ${T.c} WHERE id_organization = ? AND number = ? AND id <> ?`, [idOrg, number, id || 0]);
	if (dup) throw httpErr(409, "contracts.e.number_taken");
	const approvals = require("../approvals/approvals");
	let from = "draft";
	if (id) {
		const [[old]] = await pool.query(`SELECT * FROM ${T.c} WHERE id = ?`, [id]);
		if (!old) throw httpErr(404, "contracts.e.not_found");
		assertOrg(req, old.id_organization);
		from = old.status;
		await approvals.assertEditable("contract", id);
		if (from !== "draft" && KEY.some((k) => !sameValue(k, old[k], data[k])) && (await approvals.routed("contract", id))) throw httpErr(409, "contracts.e.use_addendum");
		// Чинний договір не повертають у чернетку в обхід погодження
		if (from !== "draft" && data.status === "draft" && (await approvals.routed("contract", id))) throw httpErr(409, "contracts.e.no_draft");
	}
	// Чернетка стає чинною після збереження: погоджується саме збережений зміст
	const target = data.status;
	const activating = from === "draft" && target !== "draft";
	if (activating) data.status = "draft";
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		if (id) {
			const [[cur]] = await conn.query(`SELECT id, id_organization, currency, date_end FROM ${T.c} WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "contracts.e.not_found");
			assertOrg(req, cur.id_organization);
			// Організацію й валюту не міняємо, якщо договір уже в замовленнях чи оплатах
			if (cur.id_organization !== idOrg || cur.currency !== currency) {
				const [[used]] = await conn.query(
					`SELECT (SELECT COUNT(*) FROM \`${P}orders\` WHERE id_contract = ?) + (SELECT COUNT(*) FROM \`${P}money_operations\` WHERE id_contract = ?) AS n`,
					[id, id]
				);
				if (Number(used.n)) throw httpErr(409, "contracts.e.locked");
			}
			// Змінилася дата закінчення — нагадати знову
			if (String(cur.date_end || "") !== String(dateEnd || "")) data.notified_end = null;
			await conn.query(`UPDATE ${T.c} SET ?, date_edit = NOW() WHERE id = ?`, [data, id]);
		} else {
			const [r] = await conn.query(`INSERT INTO ${T.c} SET ?, is_default = 0, id_user_creator = ?, date_add = NOW(), date_edit = NOW()`, [data, req.user.userId || req.user.id]);
			id = r.insertId;
		}
		// Основний договір (один на організацію × контрагента × вид × валюту; лише діючий).
		// Позначено — знімаємо позначку з інших; не вказано (API) — основний, якщо іншого основного немає.
		const scope = [idOrg, idClient, idSupplier, data.kind, currency];
		const scopeSql = `id_organization = ? AND id_client <=> ? AND id_supplier <=> ? AND kind = ? AND currency = ?`;
		const flag = b.is_default === undefined || b.is_default === null ? null : b.is_default === true || b.is_default === 1 || b.is_default === "1";
		// Чернетка зберігає намір бути основним договором: він діє після набуття чинності
		if (data.status === "draft") {
			const [[other]] = flag === null ? await conn.query(`SELECT COUNT(*) AS n FROM ${T.c} WHERE ${scopeSql} AND is_default = 1 AND status = 'active' AND id <> ?`, [...scope, id]) : [[{ n: flag ? 0 : 1 }]];
			await conn.query(`UPDATE ${T.c} SET is_default = ? WHERE id = ?`, [Number(other.n) ? 0 : 1, id]);
		}
		else if (data.status !== "active" || flag === false) await conn.query(`UPDATE ${T.c} SET is_default = 0 WHERE id = ?`, [id]);
		else if (flag === true) await conn.query(`UPDATE ${T.c} SET is_default = (id = ?) WHERE ${scopeSql} AND status <> 'draft'`, [id, ...scope]);
		else {
			const [[other]] = await conn.query(`SELECT COUNT(*) AS n FROM ${T.c} WHERE ${scopeSql} AND is_default = 1 AND status = 'active' AND id <> ?`, [...scope, id]);
			await conn.query(`UPDATE ${T.c} SET is_default = ? WHERE id = ?`, [Number(other.n) ? 0 : 1, id]);
		}
		// Графік — замінюється повністю (виконані пункти зберігають дату виконання з тіла)
		if (Array.isArray(b.schedule)) {
			await conn.query(`DELETE FROM ${T.sched} WHERE id_contract = ?`, [id]);
			const rows = [];
			for (const s of b.schedule.slice(0, 500)) {
				if (!isDate(s.due_date)) throw httpErr(400, "contracts.e.schedule_date");
				const amt = decOrNull(s.amount, "schedule");
				rows.push([id, SCHED_KINDS.includes(s.kind) ? s.kind : "payment", s.due_date, amt, String(s.description || "").trim().slice(0, 255) || null, s.done ? 1 : 0, s.done ? dateOrNull(s.date_done) || today() : null, s.done ? 1 : 0]);
			}
			if (rows.length) await conn.query(`INSERT INTO ${T.sched} (id_contract, kind, due_date, amount, description, done, date_done, notified) VALUES ?`, [rows]);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	if (activating)
		try {
			await approvals.guard("contract", id);
			await activate(id, target);
		} catch (e) {
			if (e.code !== "approval_required") throw e;
			return { id, approval: true };
		}
	return { id };
}
function sameValue(k, a, b) {
	const empty = (v) => v === null || v === undefined || v === "";
	if (empty(a) || empty(b)) return empty(a) && empty(b);
	if (["amount_total", "credit_limit", "prepay_percent"].includes(k)) return money.D(a).minus(b).isZero();
	return String(a instanceof Date ? a.toISOString().slice(0, 10) : a) === String(b);
}
/** Чернетка → чинний (або інший) стан; позначка "основний" з чернетки діє, якщо іншого основного немає або її поставили тут */
async function activate(id, status = "active") {
	const [[c]] = await pool.query(`SELECT * FROM ${T.c} WHERE id = ?`, [id]);
	if (!c) throw httpErr(404, "contracts.e.not_found");
	if (c.status !== "draft") return { id };
	const main = status === "active" && Number(c.is_default) === 1;
	if (main) await pool.query(`UPDATE ${T.c} SET is_default = 0 WHERE id_organization = ? AND id_client <=> ? AND id_supplier <=> ? AND kind = ? AND currency = ? AND status <> 'draft' AND id <> ?`, [c.id_organization, c.id_client, c.id_supplier, c.kind, c.currency, id]);
	await pool.query(`UPDATE ${T.c} SET status = ?, is_default = ?, date_edit = NOW() WHERE id = ? AND status = 'draft'`, [status, main ? 1 : 0, id]);
	return { id };
}

async function remove(req, id) {
	const [[cur]] = await pool.query(`SELECT id, id_organization FROM ${T.c} WHERE id = ?`, [id]);
	if (!cur) throw httpErr(404, "contracts.e.not_found");
	assertOrg(req, cur.id_organization);
	const [[used]] = await pool.query(
		`SELECT (SELECT COUNT(*) FROM \`${P}orders\` WHERE id_contract = ?) + (SELECT COUNT(*) FROM \`${P}deals\` WHERE id_contract = ?) + (SELECT COUNT(*) FROM \`${P}money_operations\` WHERE id_contract = ?) AS n`,
		[id, id, id]
	);
	if (Number(used.n) || (await require("./contract-terms").hasAccepted(id))) throw httpErr(409, "contracts.e.in_use");
	await require("../approvals/approvals").assertEditable("contract", id);
	const [files] = await pool.query(`SELECT file FROM ${T.files} WHERE id_contract = ?`, [id]);
	await pool.query(`DELETE FROM ${T.c} WHERE id = ?`, [id]);
	for (const f of files) await fsp.unlink(path.join(STORAGE, f.file)).catch(() => {});
	await require("../fields/fields").purge("contract", id);
	return { ok: true };
}

/* ═══ Файли ═══ */
const SAFE_NAME = /^[a-f0-9]{32}(\.[a-z0-9]{1,8})?$/;
async function addFile(req, id, tmpPath, original, mime, size, note) {
	try {
		const [[c]] = await pool.query(`SELECT id, id_organization FROM ${T.c} WHERE id = ?`, [id]);
		if (!c) throw httpErr(404, "contracts.e.not_found");
		assertOrg(req, c.id_organization);
		const ext = (path.extname(String(original || "")).toLowerCase().match(/^\.[a-z0-9]{1,8}$/) || [""])[0];
		const file = crypto.randomBytes(16).toString("hex") + ext;
		await fsp.rename(tmpPath, path.join(STORAGE, file));
		await pool.query(`INSERT INTO ${T.files} (id_contract, file, original_name, mime, size, note, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`, [
			id,
			file,
			String(original || "file").slice(0, 255),
			String(mime || "application/octet-stream").slice(0, 127),
			Number(size) || 0,
			String(note || "").trim().slice(0, 255) || null,
			req.user.userId || req.user.id,
		]);
		return { ok: true };
	} catch (e) {
		await fsp.unlink(tmpPath).catch(() => {});
		throw e;
	}
}

async function fileRow(req, idContract, idFile) {
	const [[f]] = await pool.query(`SELECT f.*, c.id_organization FROM ${T.files} f JOIN ${T.c} c ON c.id = f.id_contract WHERE f.id = ? AND f.id_contract = ?`, [idFile, idContract]);
	if (!f) throw httpErr(404, "contracts.e.not_found");
	assertOrg(req, f.id_organization);
	if (!SAFE_NAME.test(f.file)) throw httpErr(404, "contracts.e.not_found");
	return f;
}

async function streamFile(req, idContract, idFile, res) {
	const f = await fileRow(req, idContract, idFile);
	const p = path.join(STORAGE, f.file);
	await fsp.access(p).catch(() => {
		throw httpErr(404, "contracts.e.file_missing");
	});
	res.setHeader("Content-Type", f.mime || "application/octet-stream");
	res.setHeader("Content-Length", f.size);
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
	res.setHeader("Cache-Control", "private, no-store");
	res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(f.original_name)}"; filename*=UTF-8''${encodeURIComponent(f.original_name)}`);
	await pipeline(fs.createReadStream(p), res);
}

async function removeFile(req, idContract, idFile) {
	const f = await fileRow(req, idContract, idFile);
	await pool.query(`DELETE FROM ${T.files} WHERE id = ?`, [f.id]);
	await fsp.unlink(path.join(STORAGE, f.file)).catch(() => {});
	return { ok: true };
}

/* ═══ Контрагенти для вибору ═══ */
async function counterparties(q) {
	const s = String(q || "").trim();
	if (s.length < 2) return [];
	const clients = await require("../clients/queries").search(s).catch(() => []);
	const suppliers = await require("../catalog/products/suppliers").options(s).catch(() => []);
	return [...clients.slice(0, 15).map((c) => ({ type: "client", id: Number(c.id), name: c.display_name })), ...suppliers.slice(0, 15).map((x) => ({ type: "supplier", id: Number(x.id), name: x.name + (x.code ? ` (${x.code})` : "") }))];
}

/** Діючі договори для вибору (замовлення, угода): організація + контрагент; null — усі діючі організації */
async function options(req, { id_organization, id_client = null, id_supplier = null, include = null } = {}) {
	await ready();
	const oc = orgClause(req, "c.id_organization");
	const where = [`(c.status = 'active'${include ? " OR c.id = ?" : ""})${oc.sql}`];
	const params = [...(include ? [Number(include)] : []), ...oc.params];
	if (id_organization) (where.push("c.id_organization = ?"), params.push(Number(id_organization)));
	if (id_client) (where.push("c.id_client = ?"), params.push(Number(id_client)));
	if (id_supplier) (where.push("c.id_supplier = ?"), params.push(Number(id_supplier)));
	const [rows] = await pool.query(
		`SELECT c.id, c.number, c.title, c.kind, c.currency, c.is_default, c.date_sign, c.status FROM ${T.c} c WHERE ${where.join(" AND ")} ORDER BY c.is_default DESC, c.date_sign DESC, c.id DESC LIMIT 100`,
		params
	);
	return rows.map((r) => ({ ...r, id: Number(r.id), is_default: !!r.is_default }));
}

/**
 * Прив'язати договір до замовлення або угоди (вручну з картки). Договір — тієї ж організації й контрагента,
 * діючий; null — відв'язати. Оплати замовлення беруть договір замовлення (money.syncOrder).
 */
async function assign(req, entity, id, idContract) {
	const table = entity === "order" ? "orders" : entity === "deal" ? "deals" : null;
	if (!table) throw httpErr(400, "contracts.e.not_found");
	const [[rec]] = await pool.query(`SELECT id, id_organization, id_client, id_contract FROM \`${P}${table}\` WHERE id = ?`, [id]);
	if (!rec) return null;
	assertOrg(req, rec.id_organization);
	if (idContract) {
		const [[c]] = await pool.query(`SELECT id, id_organization, id_client, status FROM ${T.c} WHERE id = ?`, [idContract]);
		if (!c) throw httpErr(404, "contracts.e.not_found");
		if (c.id_organization !== rec.id_organization) throw httpErr(400, "contracts.e.other_org");
		if (rec.id_client && c.id_client && c.id_client !== rec.id_client) throw httpErr(400, "contracts.e.other_client");
		if (c.status !== "active" && Number(rec.id_contract) !== c.id) throw httpErr(409, "contracts.e.not_active");
	}
	if (Number(rec.id_contract || 0) === Number(idContract || 0)) return { from: rec.id_contract, to: rec.id_contract };
	await pool.query(`UPDATE \`${P}${table}\` SET id_contract = ? WHERE id = ?`, [idContract || null, id]);
	if (entity === "order") await require("./money").syncOrderNow(id).catch((e) => logging.error("[contracts assign]", e));
	return { from: rec.id_contract, to: idContract || null };
}

/**
 * Дані для вибору договору в картці замовлення / угоди (views/partials/contract-picker.ejs).
 * null — у користувача немає права бачити договори (блок не показується).
 */
async function pickerData(req, { entity, id, id_organization, id_client, id_contract, canEdit }) {
	const auth = require("../authorization/authorization");
	if (!auth.hasPermission(req, PAGE, "view")) return null;
	let label = null;
	if (id_contract) {
		const [[c]] = await pool.query(`SELECT number, title, status FROM ${T.c} WHERE id = ?`, [id_contract]);
		if (c) label = c.number + (c.title ? " · " + c.title : "");
	}
	return {
		url: `/api/${entity === "order" ? "orders" : "deals"}/${id}/contract/`,
		current: id_contract || null,
		label,
		id_organization,
		id_client: id_client || null,
		canEdit: !!canEdit,
		// З угоди — одразу створити договір (сторони, сума, валюта підставляються)
		newUrl: entity === "deal" && auth.hasPermission(req, PAGE, "add") ? `/finance/contracts/new/?deal=${id}` : null,
	};
}

/** Замовлення без договору → основний діючий договір продажу клієнта в організації й валюті замовлення (у транзакції) */
async function autoForOrder(conn, orderId) {
	const [[o]] = await conn.query(`SELECT id, id_organization, id_client, id_client_org, id_contract, currency_iso FROM \`${P}orders\` WHERE id = ?`, [orderId]);
	if (!o || o.id_contract || !o.id_organization) return o ? o.id_contract : null;
	// Платник — організація-покупець, якщо вказана, інакше покупець
	for (const idClient of [o.id_client_org, o.id_client].filter(Boolean)) {
		const [[c]] = await conn.query(
			`SELECT id FROM ${T.c} WHERE id_organization = ? AND id_client = ? AND kind = 'sale' AND status = 'active' AND is_default = 1 AND currency = ?
			   AND (date_end IS NULL OR date_end >= CURDATE()) LIMIT 1`,
			[o.id_organization, idClient, o.currency_iso]
		);
		if (c) {
			await conn.query(`UPDATE \`${P}orders\` SET id_contract = ? WHERE id = ?`, [c.id, orderId]);
			return c.id;
		}
	}
	return null;
}

/* ═══ Щоденне: нагадування, автопродовження, закінчення ═══ */
function notify(idUser, key, payload) {
	Promise.resolve(require("../notifications").notify({ type: "contracts.reminder", channels: ["inapp", "webpush"], audience: { user: Number(idUser) }, key, priority: 5, payload })).catch((e) => logging.error(e));
}

async function daily() {
	await ready();
	const d = today();
	const label = (r) => `${r.number}${r.title ? " · " + r.title : ""}${r.counterparty ? " · " + r.counterparty : ""}`;
	// 0. Додаткові угоди, які набрали чинності
	const addenda = await require("./contract-terms").applyDue(d);
	// 1. Автопродовження: строк минув, продовжується — нова дата закінчення
	// (давно прострочений — продовжується кілька разів, поки не дожене сьогодні)
	let renewed = 0;
	for (let i = 0; i < 60; i++) {
		const [r] = await pool.query(
			`UPDATE ${T.c} SET date_end = DATE_ADD(date_end, INTERVAL renew_months MONTH), notified_end = NULL, date_edit = NOW()
			  WHERE status = 'active' AND auto_renew = 1 AND date_end IS NOT NULL AND date_end < ?`,
			[d]
		);
		if (!r.affectedRows) break;
		if (!i) renewed = r.affectedRows;
	}
	// 2. Строк минув без продовження — закрито
	const [closed] = await pool.query(`UPDATE ${T.c} SET status = 'closed', is_default = 0, date_edit = NOW() WHERE status = 'active' AND auto_renew = 0 AND date_end IS NOT NULL AND date_end < ?`, [d]);
	// 3. Нагадування про закінчення
	const [ending] = await pool.query(
		`SELECT c.id, c.number, c.title, c.date_end, c.id_user, c.auto_renew, COALESCE(cl.display_name, s.name) AS counterparty FROM ${T.c} c
		   LEFT JOIN \`${P}clients\` cl ON cl.id = c.id_client LEFT JOIN \`${P}products_suppliers\` s ON s.id = c.id_supplier
		  WHERE c.status = 'active' AND c.date_end IS NOT NULL AND c.id_user IS NOT NULL AND c.notice_days > 0
		    AND c.date_end <= DATE_ADD(?, INTERVAL c.notice_days DAY) AND (c.notified_end IS NULL OR c.notified_end <> c.date_end)`,
		[d]
	);
	for (const r of ending) {
		notify(r.id_user, `contract_end_${r.id}_${r.date_end}`, {
			title: tSys(r.auto_renew ? "contracts.n.renews" : "contracts.n.ends", { date: String(r.date_end) }),
			message: label(r),
			url: `/finance/contracts/${r.id}/`,
			date: new Date().toISOString(),
		});
		await pool.query(`UPDATE ${T.c} SET notified_end = date_end WHERE id = ?`, [r.id]);
	}
	// 4. Пункти графіка за 3 дні (і прострочені невиконані — один раз)
	const [due] = await pool.query(
		`SELECT s.id, s.kind, s.due_date, s.amount, c.id AS id_contract, c.number, c.title, c.currency, c.id_user, COALESCE(cl.display_name, sp.name) AS counterparty
		   FROM ${T.sched} s JOIN ${T.c} c ON c.id = s.id_contract
		   LEFT JOIN \`${P}clients\` cl ON cl.id = c.id_client LEFT JOIN \`${P}products_suppliers\` sp ON sp.id = c.id_supplier
		  WHERE s.done = 0 AND s.notified = 0 AND c.status = 'active' AND c.id_user IS NOT NULL AND s.due_date <= DATE_ADD(?, INTERVAL 3 DAY)`,
		[d]
	);
	for (const s of due) {
		notify(s.id_user, `contract_due_${s.id}`, {
			title: tSys(`contracts.n.due_${s.kind}`, { date: String(s.due_date), amount: s.amount === null ? "" : `${money.D(s.amount).toFixed(money.decimalsOf(s.currency))} ${s.currency}` }),
			message: label(s),
			url: `/finance/contracts/${s.id_contract}/`,
			date: new Date().toISOString(),
		});
		await pool.query(`UPDATE ${T.sched} SET notified = 1 WHERE id = ?`, [s.id]);
	}
	return { renewed, closed: closed.affectedRows, ending: ending.length, due: due.length, addenda };
}

module.exports = {
	KINDS, STATUSES, TERMS, SCHED_KINDS, STORAGE, TMP, MAX_SIZE, ensureDirs, ready,
	list, get, save, remove, addFile, streamFile, removeFile, counterparties, options, assign, activate, assertOrg, scope, autoForOrder, pickerData, daily, today,
};
