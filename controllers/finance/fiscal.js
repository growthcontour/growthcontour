"use strict";

/**
 * Фіскальні каси (Фінанси → Фіскальні чеки): зміни, Z-звіти, звірка чеків з оплатами. Ядро не знає ні країни, ні сервісу:
 * чеки видає модуль-провайдер (для України — modules/checkbox), ядро читає його дані через один інтерфейс.
 *
 * Провайдер — registerProvider(code, {
 *   title,                                              — назва сервісу
 *   url,                                                — сторінка кас модуля
 *   registers(): [{ id, name, id_organization, id_account, fiscal_number, test, status }],
 *   state(id): { status: open | closed, serial, opened_at, balance, offline },         — наживо, із сервісу
 *   shifts({ registers: [id], from, to }): [{ id, id_register, serial, fiscal_code, closed_at, currency, sell_cash, sell_card, return_cash,
 *            return_card, service_in, service_out, initial, balance, sell_count, return_count, own: { sell, returns } }],
 *   receipts({ orders: [id] } | { registers, from, to }): [{ id, id_register, id_order, type: sell | return | service, status: done | pending | error,
 *            amount, currency, cash, fiscal_code, date, url, error }],
 *   sync({ registers, from, to }): { shifts },          — забрати Z-звіти із сервісу
 * })
 *
 * Правила (<prefix>finance_fiscal_rules) — чи потрібен чек на оплату способом: required (видає система), external (фіскалізує банк
 * або платіжна система), none (не потрібен). Без правила: онлайн, накладений платіж і готівка — required, решта — none.
 *
 * Звірка порівнює за кожним замовленням, якого стосуються оплати, повернення або чеки періоду, усі його оплати з усіма чеками:
 *   no_receipt, less, more, double, no_return, return_extra, no_payment, error, wrong_register.
 *
 * Гроші: продаж проводиться оплатою замовлення, а не Z-звітом, тому Z-звіт проводок не створює. Готівковий чек без оплати стає
 * оплатою замовлення (onReceipt), готівкове повернення списується з рахунку каси, службове внесення і видача — переміщенням між касою та вибраним рахунком.
 * Право finance.fiscal: view — перегляд, add — створити оплату з чека, edit — правила і Z-звіти.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");
const cash = require("./money");

const P = config.get("configDatabase").prefix;
const T = { rules: `\`${P}finance_fiscal_rules\``, o: `\`${P}orders\``, pay: `\`${P}orders_payments\``, ref: `\`${P}orders_refunds\``, m: `\`${P}orders_payment\``, org: `\`${P}organizations\``, acc: `\`${P}money_accounts\`` };
const { D } = money;
const MODES = ["required", "external", "none"];
const LEVELS = { no_receipt: "danger", less: "danger", double: "danger", no_return: "danger", error: "danger", wrong_register: "danger", more: "warning", return_extra: "warning", no_payment: "warning" };
/** Гроші за накладений платіж приходять пізніше за чек: доки не минуло стільки днів, це не розбіжність */
const GRACE_DAYS = 14;
const MAX_ORDERS = 5000;
const CHUNK = 500;

const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const pad = (n) => String(n).padStart(2, "0");
const ymd = (v) => (!v ? null : v instanceof Date ? `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}` : String(v).slice(0, 10));
const today = () => require("./settlements").today();
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const chunks = (a) => Array.from({ length: Math.ceil(a.length / CHUNK) }, (_, i) => a.slice(i * CHUNK, (i + 1) * CHUNK));

/* ═══ Права і таблиця ═══ */
const PAGE = "finance.fiscal";
const PAGE_NAMES = { en: "Fiscal receipts", uk: "Фіскальні чеки", de: "Kassenbelege", es: "Tiques fiscales", fr: "Tickets fiscaux", it: "Scontrini fiscali", pl: "Paragony fiskalne", nl: "Fiscale kassabonnen", pt: "Talões fiscais", ja: "税務レシート", ko: "세무 영수증", zh: "税控小票" };
let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await cash.ready();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.rules} (
  id_organization INT UNSIGNED NOT NULL,
  id_payment INT NOT NULL COMMENT 'FK orders_payment',
  mode ENUM('required','external','none') NOT NULL,
  id_user INT UNSIGNED NULL,
  date_edit DATETIME NOT NULL,
  PRIMARY KEY (id_organization, id_payment)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Чи потрібен фіскальний чек: спосіб оплати × організація'`);
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'finance'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 9)`, [PAGE, parent ? parent.id : null]);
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
	for (const k of ["registers", "state", "shifts", "receipts", "sync"]) if (typeof p[k] !== "function") throw new Error(`fiscal.registerProvider ${code}: ${k}`);
	PROVIDERS.set(String(code), p);
}
const unregisterProvider = (code) => PROVIDERS.delete(String(code));

/** Каси всіх провайдерів; idOrg — каси організації (каса без організації видна всім) */
async function registers(idOrg = null) {
	const out = [];
	for (const [provider, p] of PROVIDERS)
		for (const r of await p.registers()) if (!idOrg || !r.id_organization || Number(r.id_organization) === Number(idOrg)) out.push({ ...r, provider, provider_title: p.title, url: p.url });
	return out;
}
/** Чеки всіх провайдерів, крім чеків тестових кас: у ДПС вони не потрапляють */
async function receipts(filter) {
	const out = [];
	for (const [provider, p] of PROVIDERS) {
		const regs = new Map((await p.registers()).map((r) => [Number(r.id), r]));
		const own = filter.registers ? filter.registers.filter((r) => r.provider === provider).map((r) => r.id) : null;
		if (own && !own.length) continue;
		for (const r of await p.receipts({ ...filter, registers: own })) {
			const reg = regs.get(Number(r.id_register));
			if (!reg || !reg.test) out.push({ ...r, provider, register: reg ? reg.name : "", register_org: reg && reg.id_organization ? Number(reg.id_organization) : null });
		}
	}
	return out;
}
/** Чеки замовлень для списків: Map(id замовлення → [{ type, fiscal_code, url }]) */
async function byOrders(ids) {
	const out = new Map();
	if (!ids.length || !PROVIDERS.size) return out;
	for (const r of await receipts({ orders: ids })) {
		if (r.status !== "done" || r.type === "service") continue;
		if (!out.has(Number(r.id_order))) out.set(Number(r.id_order), []);
		out.get(Number(r.id_order)).push({ type: r.type, fiscal_code: r.fiscal_code, url: r.url, amount: r.amount });
	}
	return out;
}

/* ═══ Правила ═══ */
const defaultMode = (m) => (Number(m.is_online) || Number(m.is_cod) || m.code === "cash" ? "required" : "none");
async function modes(idOrg) {
	const [methods] = await pool.query(`SELECT id, code, is_online, is_cod FROM ${T.m}`);
	const [rows] = await pool.query(`SELECT id_payment, mode FROM ${T.rules} WHERE id_organization = ?`, [idOrg]);
	const own = new Map(rows.map((r) => [Number(r.id_payment), r.mode]));
	return new Map(methods.map((m) => [Number(m.id), { mode: own.get(Number(m.id)) || defaultMode(m), own: own.has(Number(m.id)) }]));
}
async function rules(req, idOrg) {
	await orgOf(req, idOrg);
	const map = await modes(idOrg);
	const list = await cash.paymentMethods(Number(req.user.id_lang) || 1);
	return { rows: list.map((m) => ({ id: Number(m.id), name: m.name, active: !!Number(m.active), ...(map.get(Number(m.id)) || { mode: "none", own: false }) })) };
}
async function saveRules(req, b) {
	await orgOf(req, b.id_organization);
	const [methods] = await pool.query(`SELECT id, code, is_online, is_cod FROM ${T.m}`);
	const known = new Map(methods.map((m) => [Number(m.id), m]));
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(`DELETE FROM ${T.rules} WHERE id_organization = ?`, [b.id_organization]);
		for (const r of b.rows) {
			const m = known.get(Number(r.id));
			// Збігається з типовим — не зберігається: зміна властивостей способу оплати подіє сама
			if (!m || !MODES.includes(r.mode) || r.mode === defaultMode(m)) continue;
			await conn.query(`INSERT INTO ${T.rules} (id_organization, id_payment, mode, id_user, date_edit) VALUES (?, ?, ?, ?, NOW())`, [b.id_organization, m.id, r.mode, req.user.userId || req.user.id || null]);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return rules(req, b.id_organization);
}
async function orgOf(req, id) {
	const allowed = cash.allowedOf(req);
	if (allowed && !allowed.includes(Number(id))) throw httpErr(403, "fiscal.e.forbidden");
	const [[o]] = await pool.query(`SELECT id, name_short FROM ${T.org} WHERE id = ?`, [id]);
	if (!o) throw httpErr(404, "fiscal.e.organization");
	return o;
}

/* ═══ Звірка чеків з оплатами ═══ */
/**
 * Розбіжності замовлень. orders: [{ id, reference }]; payments: [{ id_order, amount, currency, method, date }]; refunds: [{ id_order, amount, date }];
 * list — чеки; mode(method) → required | external | none; org — організація; day — сьогодні.
 */
function match({ orders, payments, refunds, list, mode, org, day }) {
	const rows = [];
	const group = (a) => a.reduce((m, x) => (m.set(Number(x.id_order), [...(m.get(Number(x.id_order)) || []), x]), m), new Map());
	const sum = (a) => a.reduce((s, x) => s.plus(x.amount), D(0));
	const last = (a) => a.map((x) => ymd(x.date)).filter(Boolean).sort().pop() || null;
	const [pays, refs, recs] = [group(payments), group(refunds), group(list)];
	for (const o of orders) {
		const id = Number(o.id);
		const all = recs.get(id) || [];
		const cur = (all[0] && all[0].currency) || (pays.get(id) || [{}])[0].currency;
		const own = (pays.get(id) || []).filter((p) => p.currency === cur);
		const done = all.filter((r) => r.status === "done");
		const sells = done.filter((r) => r.type === "sell");
		const backs = done.filter((r) => r.type === "return");
		const need = sum(own.filter((p) => mode(p.method) === "required"));
		const ext = sum(own.filter((p) => mode(p.method) === "external"));
		const other = sum(own.filter((p) => mode(p.method) === "none"));
		const sold = sum(sells);
		const back = sum(backs);
		const refunded = sum(refs.get(id) || []);
		const add = (kind, expected, actual, date, extra) => rows.push({ kind, level: LEVELS[kind], id_order: id, reference: o.reference || `#${id}`, expected: expected.toFixed(2), actual: actual.toFixed(2), diff: actual.minus(expected).toFixed(2), currency: cur || "", date, receipts: done.map((r) => r.fiscal_code).filter(Boolean), ...extra });
		const failed = all.filter((r) => r.status === "error" && !done.some((d) => d.type === r.type));
		const waits = all.some((r) => r.status === "pending");
		if (failed.length) add("error", sum(failed), D(0), last(failed), { note: failed[0].error || "" });
		const alien = done.find((r) => r.register_org && r.register_org !== org);
		if (alien) add("wrong_register", D(0), D(alien.amount), last([alien]), { note: alien.register });
		if (sold.lt(need)) {
			// Чек уже в черзі або з помилкою — показується один раз
			if (!waits && !failed.some((r) => r.type === "sell")) add(sold.sign() ? "less" : "no_receipt", need, sold, last(own));
		} else if (sold.gt(need)) {
			const paid = need.plus(ext).plus(other);
			if (ext.sign() > 0 && sold.gt(need.plus(other))) add("double", need, sold, last(sells));
			else if (sold.gt(paid)) {
				const date = last(sells);
				if (paid.sign() > 0) add("more", paid, sold, date);
				else if (!date || addDays(date, GRACE_DAYS) < day) {
					const r = sells[sells.length - 1];
					add("no_payment", D(0), sold, date, { receipt: { provider: r.provider, id: r.id } });
				}
			}
		}
		if (sold.sign() > 0) {
			// Чек повернення — не більше, ніж фіскалізовано: решту повернуто з оплат без чека
			const want = refunded.gt(sold) ? sold : refunded;
			if (back.lt(want)) {
				if (!waits && !failed.some((r) => r.type === "return")) add("no_return", want, back, last(refs.get(id) || []));
			} else if (back.gt(refunded)) add("return_extra", refunded, back, last(backs));
		}
	}
	const order = { danger: 0, warning: 1 };
	return rows.sort((a, b) => order[a.level] - order[b.level] || String(b.date || "").localeCompare(String(a.date || "")) || b.id_order - a.id_order);
}

async function reconcile(req, b) {
	await orgOf(req, b.id_organization);
	return compare(Number(b.id_organization), b.from, b.to);
}
async function compare(idOrg, from, to) {
	await ready();
	if (from > to) throw httpErr(400, "fiscal.e.dates");
	const regs = (await registers(idOrg)).filter((r) => !r.test);
	if (!regs.length) return { registers: 0, rows: [], checked: 0, partial: false };
	const range = [from, addDays(to, 1)];
	const ids = new Set();
	const [a] = await pool.query(`SELECT DISTINCT o.id FROM ${T.pay} p JOIN ${T.o} o ON o.id = p.id_order WHERE o.id_organization = ? AND o.deleted_at IS NULL AND p.status IN ('paid', 'partially_refunded', 'refunded') AND COALESCE(p.paid_at, o.date_order, o.date_add) >= ? AND COALESCE(p.paid_at, o.date_order, o.date_add) < ? ORDER BY o.id DESC LIMIT ?`, [idOrg, ...range, MAX_ORDERS + 1]);
	a.forEach((r) => ids.add(Number(r.id)));
	const [c] = await pool.query(`SELECT DISTINCT o.id FROM ${T.ref} r JOIN ${T.o} o ON o.id = r.id_order WHERE o.id_organization = ? AND o.deleted_at IS NULL AND r.date_add >= ? AND r.date_add < ? ORDER BY o.id DESC LIMIT ?`, [idOrg, ...range, MAX_ORDERS + 1]);
	c.forEach((r) => ids.add(Number(r.id)));
	(await receipts({ from, to })).forEach((r) => r.id_order && ids.add(Number(r.id_order)));
	const partial = ids.size > MAX_ORDERS;
	const map = await modes(idOrg);
	const out = { orders: [], payments: [], refunds: [], list: [] };
	for (const part of chunks([...ids].sort((x, y) => y - x).slice(0, MAX_ORDERS))) {
		// Чеки періоду належать і замовленням інших організацій: лишаються лише свої
		const [orders] = await pool.query(`SELECT id, reference FROM ${T.o} WHERE id IN (?) AND id_organization = ? AND deleted_at IS NULL`, [part, idOrg]);
		if (!orders.length) continue;
		const own = orders.map((o) => Number(o.id));
		out.orders.push(...orders);
		const [p] = await pool.query(`SELECT p.id_order, p.amount, UPPER(p.currency_iso) AS currency, COALESCE(p.id_payment_method, o.payment) AS method, COALESCE(p.paid_at, o.date_order, o.date_add) AS date FROM ${T.pay} p JOIN ${T.o} o ON o.id = p.id_order WHERE p.id_order IN (?) AND p.status IN ('paid', 'partially_refunded', 'refunded') AND p.amount > 0`, [own]);
		out.payments.push(...p);
		const [r] = await pool.query(`SELECT id_order, amount, date_add AS date FROM ${T.ref} WHERE id_order IN (?) AND amount > 0`, [own]);
		out.refunds.push(...r);
		out.list.push(...(await receipts({ orders: own })).filter((x) => x.type !== "service"));
	}
	const mode = (m) => (map.get(Number(m)) || { mode: "none" }).mode;
	return { registers: regs.length, rows: match({ ...out, mode, org: idOrg, day: today() }), checked: out.orders.length, partial };
}

/* ═══ Зміни і Z-звіти ═══ */
async function shifts(req, b) {
	await orgOf(req, b.id_organization);
	if (b.from > b.to) throw httpErr(400, "fiscal.e.dates");
	const regs = await registers(b.id_organization);
	const rows = [];
	const totals = new Map();
	for (const [provider, p] of PROVIDERS) {
		const own = new Map(regs.filter((r) => r.provider === provider).map((r) => [Number(r.id), r]));
		if (!own.size) continue;
		for (const s of await p.shifts({ registers: [...own.keys()], from: b.from, to: b.to })) {
			const reg = own.get(Number(s.id_register));
			const sell = D(s.sell_cash).plus(s.sell_card);
			const returns = D(s.return_cash).plus(s.return_card);
			const diff = sell.minus(returns).minus(D(s.own.sell).minus(s.own.returns));
			let book = null;
			if (reg.id_account && s.balance !== null) book = (await cash.balances([Number(reg.id_account)], ymd(s.closed_at))).get(Number(reg.id_account));
			rows.push({
				...s, provider, register: reg.name, test: !!reg.test, closed_at: s.closed_at,
				sell: sell.toFixed(2), returns: returns.toFixed(2), diff: diff.toFixed(2),
				book: book === undefined || book === null ? null : book.toFixed(2), cash_diff: book === undefined || book === null ? null : D(s.balance).minus(book).toFixed(2),
			});
			if (reg.test) continue;
			const t = totals.get(s.currency) || { sell_cash: D(0), sell_card: D(0), returns: D(0) };
			totals.set(s.currency, { sell_cash: t.sell_cash.plus(s.sell_cash), sell_card: t.sell_card.plus(s.sell_card), returns: t.returns.plus(returns) });
		}
	}
	rows.sort((x, y) => new Date(y.closed_at) - new Date(x.closed_at));
	return { rows, totals: [...totals].map(([currency, t]) => ({ currency, sell_cash: t.sell_cash.toFixed(2), sell_card: t.sell_card.toFixed(2), returns: t.returns.toFixed(2), net: t.sell_cash.plus(t.sell_card).minus(t.returns).toFixed(2) })) };
}
async function sync(req, b) {
	await orgOf(req, b.id_organization);
	if (b.from > b.to) throw httpErr(400, "fiscal.e.dates");
	const regs = await registers(b.id_organization);
	let n = 0;
	for (const [provider, p] of PROVIDERS) {
		const own = regs.filter((r) => r.provider === provider && r.status).map((r) => Number(r.id));
		if (own.length) n += (await p.sync({ registers: own, from: b.from, to: b.to })).shifts;
	}
	return { shifts: n };
}
/** Каси зі станом зміни наживо; каса, яка не відповіла, не приховує інших */
async function overview(req, b) {
	await orgOf(req, b.id_organization);
	const rows = await Promise.all(
		(await registers(b.id_organization)).map(async (r) => {
			const row = { id: Number(r.id), provider: r.provider_title, name: r.name, url: r.url, fiscal_number: r.fiscal_number, test: !!r.test, active: !!r.status, no_organization: !r.id_organization, no_account: !r.id_account };
			if (!r.status) return row;
			try {
				return { ...row, state: await PROVIDERS.get(r.provider).state(r.id) };
			} catch (e) {
				return { ...row, failed: true };
			}
		})
	);
	return { rows };
}

/* ═══ Чек → гроші ═══ */
/**
 * Провайдер викликає після фіскалізації чека. r: { provider, id (незмінний номер чека), type: sell | return | service, id_order, amount
 * (службова видача — від'ємна), id_refund — повернення замовлення, якщо відоме, currency, cash, date, id_account — каса, id_account_other — другий рахунок службової операції, record — створювати оплату }.
 * Повторний виклик нічого не задвоює.
 */
async function onReceipt(r) {
	await ready();
	if (r.type === "service") return service(r);
	if (r.type === "return" && r.cash && r.record && r.id_order && r.id_account) return cashReturn(r);
	if (r.type !== "sell" || !r.cash || !r.record || !r.id_order) return null;
	return cash.recordOrderPayment({ id_order: r.id_order, driver: "fiscal", ref: `${r.provider}:${r.id}`, amount: r.amount, currency: r.currency, paid_at: r.date, id_account: r.id_account, cap: true });
}
/** Готівку за чеком повернення видано з каси: видача за цим поверненням списується з рахунку каси, а не з основного */
async function cashReturn(r) {
	await cash.syncOrderNow(r.id_order);
	const O = `\`${P}money_operations\``;
	const [ops] = await pool.query(
		`SELECT o.id, o.id_account, o.amount, o.source_ref FROM ${O} o JOIN ${T.acc} a ON a.id = ? AND a.id_organization = o.id_organization AND a.currency = o.currency
		  WHERE o.entity = 'order' AND o.id_entity = ? AND o.source = 'order_refund' AND o.status = 'posted' ORDER BY o.id DESC`,
		[r.id_account, r.id_order]
	);
	const op = r.id_refund ? ops.find((o) => o.source_ref === `${r.id_order}:${r.id_refund}`) : ops.find((o) => D(o.amount).eq(r.amount) && Number(o.id_account) !== Number(r.id_account));
	if (!op || Number(op.id_account) === Number(r.id_account)) return null;
	await pool.query(`UPDATE ${O} SET id_account = ?, date_edit = NOW() WHERE id = ?`, [r.id_account, op.id]);
	await require("./settlements").syncMoneyOpNow(op.id);
	return { id: op.id };
}
async function service(r) {
	const amount = D(r.amount);
	if (!r.id_account || !r.id_account_other || !amount.sign()) return null;
	const ref = `${r.provider}:${r.id}`;
	const [[dup]] = await pool.query(`SELECT id FROM \`${P}money_operations\` WHERE source = 'fiscal_service' AND source_ref = ?`, [ref]);
	if (dup) return { id: dup.id };
	const [accs] = await pool.query(`SELECT id, id_organization, currency FROM ${T.acc} WHERE id IN (?)`, [[r.id_account, r.id_account_other]]);
	const [box, other] = [r.id_account, r.id_account_other].map((id) => accs.find((a) => Number(a.id) === Number(id)));
	if (!box || !other || box.id === other.id || Number(box.id_organization) !== Number(other.id_organization) || box.currency !== r.currency || other.currency !== r.currency) throw httpErr(409, "fiscal.e.accounts");
	const into = amount.sign() > 0;
	const value = (into ? amount : amount.neg()).toFixed(4);
	const conn = await pool.getConnection();
	let op;
	try {
		await conn.beginTransaction();
		op = await cash.insertSystem(conn, {
			id_organization: box.id_organization, type: "transfer", op_date: r.date, amount: value, currency: r.currency, item_code: "transfer",
			id_account: into ? other.id : box.id, id_account_to: into ? box.id : other.id, amount_to: value, currency_to: r.currency,
			source: "fiscal_service", source_ref: ref, description: r.fiscal_code ? `№ ${r.fiscal_code}` : null, id_user: r.id_user || null,
		});
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		// Паралельний виклик (вебхук і розклад) уже створив операцію
		if (e.code === "ER_DUP_ENTRY") return null;
		throw e;
	} finally {
		conn.release();
	}
	await require("./settlements").syncMoneyOpNow(op.id);
	return op;
}
/** Зі звірки: чек є, оплати немає — створити оплату на суму чека */
async function createPayment(req, b) {
	const [[o]] = await pool.query(`SELECT id, id_organization FROM ${T.o} WHERE id = ? AND deleted_at IS NULL`, [b.id_order]);
	if (!o) throw httpErr(404, "fiscal.e.order");
	await orgOf(req, o.id_organization);
	const r = (await receipts({ orders: [Number(b.id_order)] })).find((x) => x.type === "sell" && x.status === "done" && x.provider === b.provider && String(x.id) === String(b.id_receipt));
	if (!r) throw httpErr(404, "fiscal.e.receipt");
	const reg = (await registers()).find((x) => x.provider === r.provider && Number(x.id) === Number(r.id_register));
	const res = await cash.recordOrderPayment({ id_order: o.id, driver: "fiscal", ref: `${r.provider}:${r.id}`, amount: r.amount, currency: r.currency, paid_at: r.date, id_account: r.cash && reg && Number(reg.id_organization) === Number(o.id_organization) ? reg.id_account : null, cap: true });
	if (!res) throw httpErr(409, "fiscal.e.paid");
	return res;
}

/* ═══ Закриття місяця і робочий стіл ═══ */
async function closeStep(idOrg, period) {
	const from = `${period}-01`;
	const [y, m] = period.split("-").map(Number);
	const r = await compare(idOrg, from, new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10));
	if (!r.registers) return { status: "skipped", message: "closing.msg.fiscal_none" };
	const n = r.rows.filter((x) => x.level === "danger").length;
	return n ? { status: "warn", message: "closing.msg.fiscal_diff", vars: { n } } : { status: "ok", message: "closing.msg.fiscal_ok", vars: { n: r.checked } };
}
async function problems(idOrg) {
	const day = today();
	const r = await compare(idOrg, addDays(day, -30), day);
	return r.rows.filter((x) => x.level === "danger").length;
}

module.exports = { MODES, GRACE_DAYS, PAGE, ready, registerProvider, unregisterProvider, hasProviders: () => PROVIDERS.size > 0, registers, byOrders, rules, saveRules, reconcile, shifts, sync, overview, onReceipt, createPayment, closeStep, problems, _test: { match } };
