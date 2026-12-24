"use strict";

/**
 * Договори: додаткові угоди, санкції і претензії (картка договору — controllers/finance/contracts.js).
 *
 *   <prefix>contracts_addenda   — додаткові угоди. changes — нові значення умов договору (FIELDS), before_values — попередні.
 *     draft → active: якщо для виду документа contract_addendum є маршрут погодження, спершу погодження. Умови змінюються в
 *     договорі з дати набрання чинності (майбутні — щоденною задачею). Скасувати можна останню застосовану: умови повертаються.
 *   <prefix>contracts_penalties — штрафні умови: подія (прострочення оплати, поставки, інше), хто платить (them — контрагент,
 *     us — ми), спосіб (day — % за день, once — % одноразово, fixed — сума), пільгові дні, найбільший % від суми.
 *   <prefix>contracts_claims    — претензії: розрахунок за умовою, стан draft → sent → accepted / rejected. Визнана претензія
 *     створює запис "претензія" у взаєморозрахунках, який проводиться в обліку; скасування визнання його прибирає.
 *
 * Прострочення оплати рахується за взаєморозрахунками договору: платежі закривають найстаріші борги; день сплати не
 * враховується; на самі претензії санкції не нараховуються. Законна межа % за день — від пакета країни організації:
 * registerPenaltyLimit(country, async (date) => річний %), діє для договорів у валюті організації.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const money = require("../../helpers/money");
const { D } = money;

const T = { c: `\`${P}contracts\``, a: `\`${P}contracts_addenda\``, p: `\`${P}contracts_penalties\``, q: `\`${P}contracts_claims\``, s: `\`${P}settlements\``, u: `\`${P}users\``, org: `\`${P}organizations\``, f: `\`${P}contracts_files\`` };
const httpErr = (status, message, vars, extra) => Object.assign(new Error(message), { status, vars, params: vars }, extra || {});
const EVENTS = ["payment", "delivery", "other"];
const PARTIES = ["them", "us"];
const MODES = ["day", "once", "fixed"];
const CLAIM_STATUSES = ["draft", "sent", "accepted", "rejected"];
/** Умови договору, які змінює додаткова угода */
const FIELDS = ["amount_total", "credit_limit", "payment_terms", "payment_days", "prepay_percent", "date_end", "auto_renew", "title"];
const TERMS = ["prepay", "postpay", "partial", "schedule"];
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const ymd = (v) => (v ? String(v instanceof Date ? new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString() : v).slice(0, 10) : null);
const json = (v, d) => (v === null || v === undefined ? d : typeof v === "string" ? JSON.parse(v) : v);
const text = (v, n) => String(v === null || v === undefined ? "" : v).trim().slice(0, n);
const me = (req) => Number(req.user.userId || req.user.id);
const today = () => require("./contracts").today();
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.a} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_contract INT UNSIGNED NOT NULL,
			  number VARCHAR(64) NOT NULL,
			  title VARCHAR(255) NULL,
			  date_sign DATE NULL,
			  date_from DATE NOT NULL COMMENT 'Умови діють з',
			  status VARCHAR(12) NOT NULL DEFAULT 'draft' COMMENT 'draft, active, cancelled',
			  changes JSON NOT NULL,
			  before_values JSON NULL COMMENT 'Умови договору до застосування',
			  date_applied DATETIME NULL,
			  id_file INT UNSIGNED NULL COMMENT 'contracts_files: скан',
			  note VARCHAR(1000) NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_contract (id_contract, date_from),
			  KEY idx_apply (status, date_applied, date_from),
			  CONSTRAINT \`${P}fk_cadd_contract\` FOREIGN KEY (id_contract) REFERENCES ${T.c} (id) ON DELETE CASCADE
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Додаткові угоди договорів'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.p} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_contract INT UNSIGNED NOT NULL,
			  event VARCHAR(12) NOT NULL COMMENT 'payment, delivery, other',
			  party VARCHAR(8) NOT NULL COMMENT 'them — платить контрагент, us — ми',
			  mode VARCHAR(8) NOT NULL COMMENT 'day — % за день, once — % одноразово, fixed — сума',
			  rate DECIMAL(18,4) NOT NULL,
			  grace_days SMALLINT UNSIGNED NOT NULL DEFAULT 0,
			  cap_percent DECIMAL(7,2) NULL COMMENT 'Не більше % від суми зобов''язання',
			  legal_cap TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'Обмежувати ставкою за законом',
			  description VARCHAR(500) NULL,
			  PRIMARY KEY (id),
			  KEY idx_contract (id_contract),
			  CONSTRAINT \`${P}fk_cpen_contract\` FOREIGN KEY (id_contract) REFERENCES ${T.c} (id) ON DELETE CASCADE
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Штрафні умови договорів'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.q} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_contract INT UNSIGNED NOT NULL,
			  number VARCHAR(64) NOT NULL,
			  date_claim DATE NOT NULL,
			  event VARCHAR(12) NOT NULL,
			  party VARCHAR(8) NOT NULL,
			  date_from DATE NULL,
			  date_to DATE NULL,
			  amount DECIMAL(18,4) NOT NULL,
			  currency CHAR(3) NOT NULL,
			  calc JSON NULL COMMENT 'Знімок розрахунку',
			  status VARCHAR(12) NOT NULL DEFAULT 'draft',
			  settlement_ref VARCHAR(64) NULL COMMENT 'settlements.source_ref визнаної претензії',
			  note VARCHAR(1000) NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_contract (id_contract, date_claim),
			  CONSTRAINT \`${P}fk_ccl_contract\` FOREIGN KEY (id_contract) REFERENCES ${T.c} (id) ON DELETE CASCADE
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Претензії за договорами'`);
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}
async function tx(fn) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const r = await fn(conn);
		await conn.commit();
		return r;
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}
/** Договір з перевіркою доступу до організації */
async function contractOf(req, id, q = pool, lock = false) {
	const [[c]] = await q.query(`SELECT * FROM ${T.c} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id) || 0]);
	if (!c) throw httpErr(404, "contracts.e.not_found");
	if (req) require("./contracts").assertOrg(req, c.id_organization);
	return c;
}
function amountOf(v, positive = true) {
	const s = text(v, 40).replace(/\s/g, "").replace(",", ".");
	if (!money.isNumeric(s) || D(s).sign() < 0 || (positive && D(s).isZero())) throw httpErr(400, "contracts.e.amount");
	return D(s);
}

/* ═══ Додаткові угоди ═══ */
const shapeAddendum = (r) => ({ id: Number(r.id), id_contract: Number(r.id_contract), number: r.number, title: r.title || "", date_sign: ymd(r.date_sign), date_from: ymd(r.date_from), status: r.status, changes: json(r.changes, {}), before: json(r.before_values, null), applied: !!r.date_applied, id_file: r.id_file ? Number(r.id_file) : null, note: r.note || "" });
/** Перевірити зміни: лише відомі поля, кожне у форматі договору */
function cleanChanges(src) {
	const out = {};
	for (const k of FIELDS) {
		if (!src || !Object.prototype.hasOwnProperty.call(src, k)) continue;
		const v = src[k];
		const empty = v === null || v === undefined || String(v).trim() === "";
		if (k === "auto_renew") out[k] = v === true || v === 1 || v === "1" ? 1 : 0;
		else if (k === "title") out[k] = text(v, 255) || null;
		else if (k === "payment_terms") {
			if (!TERMS.includes(v)) throw httpErr(400, "contracts.e.terms");
			out[k] = v;
		} else if (k === "date_end") {
			if (!empty && !isDate(v)) throw httpErr(400, "contracts.e.dates");
			out[k] = empty ? null : v;
		} else if (k === "payment_days") {
			const n = Number(empty ? 0 : v);
			if (!Number.isInteger(n) || n < 0 || n > 3650) throw httpErr(400, "contracts.e.amount");
			out[k] = n;
		} else {
			const n = empty ? null : amountOf(v, false);
			if (k === "prepay_percent" && n && n.gt(100)) throw httpErr(400, "contracts.e.percent");
			out[k] = n === null ? null : n.toFixed(k === "prepay_percent" ? 2 : 4);
		}
	}
	if (!Object.keys(out).length) throw httpErr(400, "contracts.e.no_changes");
	return out;
}
async function addendum(req, id, q = pool, lock = false) {
	const [[a]] = await q.query(`SELECT * FROM ${T.a} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id) || 0]);
	if (!a) throw httpErr(404, "contracts.e.not_found");
	await contractOf(req, a.id_contract, q);
	return a;
}
async function saveAddendum(req, b) {
	await ready();
	const c = await contractOf(req, b.id_contract);
	if (c.status === "draft") throw httpErr(409, "contracts.e.addendum_draft");
	const number = text(b.number, 64);
	if (!number) throw httpErr(400, "contracts.e.number");
	if (!isDate(b.date_from)) throw httpErr(400, "contracts.e.addendum_date");
	const [[dup]] = await pool.query(`SELECT id FROM ${T.a} WHERE id_contract = ? AND number = ? AND id <> ?`, [c.id, number, Number(b.id) || 0]);
	if (dup) throw httpErr(409, "contracts.e.addendum_number");
	let file = Number(b.id_file) || null;
	if (file) {
		const [[f]] = await pool.query(`SELECT id FROM ${T.f} WHERE id = ? AND id_contract = ?`, [file, c.id]);
		if (!f) file = null;
	}
	const changes = cleanChanges(b.changes);
	if (changes.date_end && c.date_start && changes.date_end < ymd(c.date_start)) throw httpErr(400, "contracts.e.dates");
	const row = { number, title: text(b.title, 255) || null, date_sign: isDate(b.date_sign) ? b.date_sign : null, date_from: b.date_from, changes: JSON.stringify(changes), id_file: file, note: text(b.note, 1000) || null };
	if (Number(b.id)) {
		const a = await addendum(req, b.id);
		if (a.status !== "draft" || Number(a.id_contract) !== Number(c.id)) throw httpErr(409, "contracts.e.addendum_state");
		await require("../approvals/approvals").assertEditable("contract_addendum", a.id);
		await pool.query(`UPDATE ${T.a} SET ?, date_edit = NOW() WHERE id = ? AND status = 'draft'`, [row, a.id]);
		return { id: Number(a.id) };
	}
	const [r] = await pool.query(`INSERT INTO ${T.a} SET ?, status = 'draft', date_add = NOW(), date_edit = NOW()`, [{ id_contract: c.id, id_user: me(req), ...row }]);
	return { id: Number(r.insertId) };
}
/** Записати умови угоди в договір (у транзакції); попередні значення лишаються в угоді */
async function applyTo(conn, a) {
	const c = await contractOf(null, a.id_contract, conn, true);
	const changes = json(a.changes, {});
	const before = Object.fromEntries(Object.keys(changes).map((k) => [k, k === "date_end" ? ymd(c[k]) : c[k] === undefined ? null : c[k]]));
	const set = { ...changes };
	if ("date_end" in changes && ymd(c.date_end) !== changes.date_end) set.notified_end = null;
	const terms = changes.payment_terms || c.payment_terms;
	if (!["postpay", "partial"].includes(terms) && "payment_terms" in changes) set.payment_days = null;
	if (terms !== "partial" && "payment_terms" in changes) set.prepay_percent = null;
	for (const k of ["payment_days", "prepay_percent"]) if (k in set && !(k in before)) before[k] = c[k];
	if ("auto_renew" in set && !(("date_end" in set ? set.date_end : c.date_end))) set.auto_renew = 0;
	await conn.query(`UPDATE ${T.c} SET ?, date_edit = NOW() WHERE id = ?`, [set, c.id]);
	await conn.query(`UPDATE ${T.a} SET status = 'active', before_values = ?, date_applied = NOW(), date_edit = NOW() WHERE id = ?`, [JSON.stringify(before), a.id]);
}
async function activateAddendum(req, id) {
	await ready();
	const pre = await addendum(req, id);
	if (pre.status !== "draft") throw httpErr(409, "contracts.e.addendum_state");
	await require("../approvals/approvals").guard("contract_addendum", pre.id);
	await tx(async (conn) => {
		const a = await addendum(req, id, conn, true);
		if (a.status !== "draft") throw httpErr(409, "contracts.e.addendum_state");
		const [[later]] = await conn.query(`SELECT id FROM ${T.a} WHERE id_contract = ? AND status = 'active' AND date_from > ? LIMIT 1`, [a.id_contract, ymd(a.date_from)]);
		if (later) throw httpErr(409, "contracts.e.addendum_order");
		if (ymd(a.date_from) > today()) await conn.query(`UPDATE ${T.a} SET status = 'active', date_edit = NOW() WHERE id = ?`, [a.id]);
		else await applyTo(conn, a);
	});
	return { id: Number(pre.id) };
}
async function cancelAddendum(req, id) {
	await ready();
	await tx(async (conn) => {
		const a = await addendum(req, id, conn, true);
		if (a.status !== "active") throw httpErr(409, "contracts.e.addendum_state");
		if (a.date_applied) {
			const [[later]] = await conn.query(`SELECT id FROM ${T.a} WHERE id_contract = ? AND status = 'active' AND date_applied IS NOT NULL AND (date_from > ? OR (date_from = ? AND id > ?)) LIMIT 1`, [a.id_contract, ymd(a.date_from), ymd(a.date_from), a.id]);
			if (later) throw httpErr(409, "contracts.e.addendum_last");
			await conn.query(`UPDATE ${T.c} SET ?, date_edit = NOW() WHERE id = ?`, [json(a.before_values, {}), a.id_contract]);
		}
		await conn.query(`UPDATE ${T.a} SET status = 'cancelled', date_edit = NOW() WHERE id = ?`, [a.id]);
	});
	return { id: Number(id) };
}
async function removeAddendum(req, id) {
	await ready();
	const a = await addendum(req, id);
	if (a.status !== "draft") throw httpErr(409, "contracts.e.addendum_state");
	await require("../approvals/approvals").assertEditable("contract_addendum", a.id);
	await pool.query(`DELETE FROM ${T.a} WHERE id = ? AND status = 'draft'`, [a.id]);
	return {};
}
/** Щоденно: угоди, дата яких настала. Виконується перед закриттям і продовженням договорів */
async function applyDue(date) {
	await ready();
	const [rows] = await pool.query(`SELECT id FROM ${T.a} WHERE status = 'active' AND date_applied IS NULL AND date_from <= ? ORDER BY date_from, id`, [date]);
	for (const r of rows)
		await tx(async (conn) => {
			const [[a]] = await conn.query(`SELECT * FROM ${T.a} WHERE id = ? FOR UPDATE`, [r.id]);
			if (a && a.status === "active" && !a.date_applied) await applyTo(conn, a);
		}).catch((e) => require("../../logging/logging").error("[contract addenda]", e));
	return rows.length;
}

/* ═══ Штрафні умови ═══ */
const shapePenalty = (r) => ({ id: Number(r.id), event: r.event, party: r.party, mode: r.mode, rate: D(r.rate).toString(), grace_days: Number(r.grace_days), cap_percent: r.cap_percent === null ? null : D(r.cap_percent).toString(), legal_cap: !!Number(r.legal_cap), description: r.description || "" });
async function savePenalties(req, b) {
	await ready();
	const c = await contractOf(req, b.id_contract);
	const rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 50).map((r) => {
		if (!EVENTS.includes(r.event) || !PARTIES.includes(r.party) || !MODES.includes(r.mode)) throw httpErr(400, "contracts.e.penalty");
		const rate = amountOf(r.rate);
		if (r.mode !== "fixed" && rate.gt(100)) throw httpErr(400, "contracts.e.percent");
		const cap = r.cap_percent === null || r.cap_percent === undefined || r.cap_percent === "" ? null : amountOf(r.cap_percent).toFixed(2);
		return [c.id, r.event, r.party, r.mode, rate.toFixed(4), Math.max(0, Math.min(365, parseInt(r.grace_days, 10) || 0)), cap, r.legal_cap === false ? 0 : 1, text(r.description, 500) || null];
	});
	await tx(async (conn) => {
		await conn.query(`DELETE FROM ${T.p} WHERE id_contract = ?`, [c.id]);
		if (rows.length) await conn.query(`INSERT INTO ${T.p} (id_contract, event, party, mode, rate, grace_days, cap_percent, legal_cap, description) VALUES ?`, [rows]);
	});
	return {};
}

/* ═══ Розрахунок санкцій ═══ */
const LIMITS = new Map();
function registerPenaltyLimit(country, fn) {
	const c = String(country || "").toUpperCase();
	if (!/^[A-Z]{2}$/.test(c) || typeof fn !== "function") throw new Error("contracts.registerPenaltyLimit: country, fn");
	LIMITS.set(c, fn);
}
/**
 * Прострочені частини боргу за рухами [{ amount, doc_date, due_date, kind, document }] (sign 1 — борг контрагента, −1 — наш):
 * [{ document, due, amount, paid (дата або null) }]. Борги гасяться від найстарішого, переплата зараховується в новий борг.
 */
function lateParts(rows, sign = 1) {
	const debts = [];
	const parts = [];
	let credits = [];
	const pay = (d, amount, date) => {
		d.open = d.open.minus(amount);
		parts.push({ debt: d, amount, paid: date });
	};
	for (const r of rows) {
		const a = D(r.amount).times(sign);
		const date = ymd(r.doc_date);
		if (a.sign() > 0) {
			const d = { document: r.document || "", due: ymd(r.due_date) || date, open: a, claim: r.kind === "claim" };
			debts.push(d);
			for (const c of credits) {
				if (d.open.isZero()) break;
				const use = money.min(c.left, d.open);
				if (use.isZero()) continue;
				c.left = c.left.minus(use);
				pay(d, use, date);
			}
			credits = credits.filter((c) => !c.left.isZero());
		} else if (a.sign() < 0) {
			let left = a.neg();
			for (const d of debts) {
				if (left.isZero()) break;
				if (d.open.isZero()) continue;
				const use = money.min(left, d.open);
				left = left.minus(use);
				pay(d, use, date);
			}
			if (!left.isZero()) credits.push({ left });
		}
	}
	for (const d of debts) if (!d.open.isZero()) parts.push({ debt: d, amount: d.open, paid: null });
	return parts.filter((x) => !x.debt.claim).map((x) => ({ document: x.debt.document, due: x.debt.due, amount: x.amount, paid: x.paid }));
}
/**
 * Санкція за простроченою частиною за період [from, to]. День сплати не враховується; пільгові дні відкладають початок:
 * сплачено в їх межах — санкції немає, пізніше — рахується з першого дня прострочення.
 * limit(date) — найбільший % за день або null. → { days, first, last, rate, amount, limited } | null
 */
async function charge(part, rule, from, to, limit) {
	const start = addDays(part.due, 1);
	const end = part.paid ? addDays(part.paid, -1) : to;
	if (daysBetween(part.due, end) <= rule.grace_days) return null;
	const first = start > from ? start : from;
	const last = end < to ? end : to;
	const days = daysBetween(first, last) + 1;
	if (days <= 0) return null;
	let amount;
	let limited = false;
	if (rule.mode === "fixed" || rule.mode === "once") {
		// Одноразова санкція належить періоду, у якому закінчилися пільгові дні
		const moment = addDays(part.due, 1 + rule.grace_days);
		if (moment < from || moment > to) return null;
		amount = rule.mode === "fixed" ? D(rule.rate) : part.amount.times(rule.rate).div(100, 8);
	} else {
		let percent = D(0);
		for (let i = 0; i < days; i++) {
			const cap = limit ? await limit(addDays(first, i)) : null;
			const over = cap && D(rule.rate).gt(cap);
			if (over) limited = true;
			percent = percent.plus(over ? cap : rule.rate);
		}
		amount = part.amount.times(percent).div(100, 10);
	}
	if (rule.cap_percent) amount = money.min(amount, part.amount.times(rule.cap_percent).div(100, 8));
	return { days, first, last, rate: String(rule.rate), amount, limited };
}
/** Межа % за день для організації: річний % пакета країни / днів у році */
async function limitOf(c, rule) {
	if (!rule.legal_cap || rule.mode !== "day") return null;
	const [[o]] = await pool.query(`SELECT country, base_currency FROM ${T.org} WHERE id = ?`, [c.id_organization]);
	const fn = o && LIMITS.get(String(o.country || "").toUpperCase());
	if (!fn || (o.base_currency && o.base_currency !== c.currency)) return null;
	const cache = new Map();
	return async (date) => {
		if (!cache.has(date)) {
			const v = await fn(date);
			const y = Number(date.slice(0, 4));
			cache.set(date, v === null || v === undefined ? null : D(v).div((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 366 : 365, 10));
		}
		return cache.get(date);
	};
}
/** Розрахунок претензії: прострочення оплати — за взаєморозрахунками, інші події — від введеної суми і строку */
async function calculate(req, b) {
	await ready();
	const c = await contractOf(req, b.id_contract);
	const [[p]] = await pool.query(`SELECT * FROM ${T.p} WHERE id = ? AND id_contract = ?`, [Number(b.id_penalty) || 0, c.id]);
	if (!p) throw httpErr(400, "contracts.e.penalty");
	const rule = shapePenalty(p);
	if (!isDate(b.date_from) || !isDate(b.date_to) || b.date_to < b.date_from || daysBetween(b.date_from, b.date_to) > 3700) throw httpErr(400, "contracts.e.claim_period");
	const dp = money.decimalsOf(c.currency);
	let parts;
	if (rule.event === "payment") {
		const [rows] = await pool.query(`SELECT amount, doc_date, due_date, kind, document FROM ${T.s} WHERE id_contract = ? AND id_organization = ? AND currency = ? AND doc_date <= ? ORDER BY doc_date, id`, [c.id, c.id_organization, c.currency, b.date_to]);
		parts = lateParts(rows, rule.party === "them" ? 1 : -1);
	} else {
		if (!isDate(b.due)) throw httpErr(400, "contracts.e.claim_due");
		if (b.done && (!isDate(b.done) || b.done < b.due)) throw httpErr(400, "contracts.e.claim_due");
		parts = [{ document: text(b.document, 128), due: b.due, amount: amountOf(b.base), paid: b.done || null }];
	}
	const limit = await limitOf(c, rule);
	const lines = [];
	for (const x of parts) {
		const r = await charge(x, rule, b.date_from, b.date_to, limit);
		if (!r) continue;
		const sum = r.amount.round(dp);
		if (!sum.isZero()) lines.push({ document: x.document, due: x.due, paid: x.paid, base: x.amount.toFixed(dp), from: r.first, to: r.last, days: r.days, rate: r.rate, limited: r.limited, amount: sum.toFixed(dp) });
	}
	return { rule, currency: c.currency, lines, total: lines.reduce((s, l) => s.plus(l.amount), D(0)).toFixed(dp), limited: lines.some((l) => l.limited) };
}

/* ═══ Претензії ═══ */
const shapeClaim = (r) => ({ id: Number(r.id), id_contract: Number(r.id_contract), number: r.number, date_claim: ymd(r.date_claim), event: r.event, party: r.party, date_from: ymd(r.date_from), date_to: ymd(r.date_to), amount: D(r.amount).toFixed(money.decimalsOf(r.currency)), currency: r.currency, calc: json(r.calc, null), status: r.status, note: r.note || "" });
async function claimOf(req, id) {
	const [[q]] = await pool.query(`SELECT * FROM ${T.q} WHERE id = ?`, [Number(id) || 0]);
	if (!q) throw httpErr(404, "contracts.e.not_found");
	return { q, c: await contractOf(req, q.id_contract) };
}
async function saveClaim(req, b) {
	const number = text(b.number, 64);
	if (!number) throw httpErr(400, "contracts.e.claim_number");
	if (!isDate(b.date_claim)) throw httpErr(400, "contracts.e.claim_date");
	const calc = await calculate(req, b);
	if (!calc.lines.length) throw httpErr(409, "contracts.e.claim_empty");
	const [r] = await pool.query(`INSERT INTO ${T.q} SET ?, status = 'draft', date_add = NOW(), date_edit = NOW()`, [{ id_contract: Number(b.id_contract), number, date_claim: b.date_claim, event: calc.rule.event, party: calc.rule.party, date_from: b.date_from, date_to: b.date_to, amount: D(calc.total).toFixed(4), currency: calc.currency, calc: JSON.stringify({ rule: calc.rule, lines: calc.lines }), note: text(b.note, 1000) || null, id_user: me(req) }]);
	return { id: Number(r.insertId) };
}
/** Стан претензії: sent, rejected, accepted (запис у взаєморозрахунках), draft (повернути) */
async function setClaim(req, b) {
	await ready();
	const { q, c } = await claimOf(req, b.id);
	const flow = { draft: ["sent"], sent: ["accepted", "rejected", "draft"], accepted: ["sent"], rejected: ["sent"] };
	if (!CLAIM_STATUSES.includes(b.status) || !flow[q.status].includes(b.status)) throw httpErr(409, "contracts.e.claim_state");
	const st = require("./settlements");
	let ref = null;
	// Спершу зайняти стан: два одночасні натискання не створять два записи у взаєморозрахунках
	const take = async () => {
		const [r] = await pool.query(`UPDATE ${T.q} SET status = ?, date_edit = NOW() WHERE id = ? AND status = ?`, [b.status, q.id, q.status]);
		if (!r.affectedRows) throw httpErr(409, "contracts.e.claim_state");
	};
	const giveBack = async (e) => {
		await pool.query(`UPDATE ${T.q} SET status = ? WHERE id = ?`, [q.status, q.id]);
		throw e;
	};
	if (b.status === "accepted") {
		if (!isDate(b.date)) throw httpErr(400, "contracts.e.claim_date");
		let amount = q.amount;
		// Визнано частково — сума не більша за заявлену
		if (b.amount !== null && b.amount !== undefined && b.amount !== "") {
			amount = amountOf(b.amount).toFixed(4);
			if (D(amount).gt(q.amount)) throw httpErr(400, "contracts.e.claim_amount");
		}
		const type = c.id_client ? "client" : "supplier";
		await take();
		ref = (await st.adjust(req, { action: "claim", party_type: type, id_party: c.id_client || c.id_supplier, id_organization: c.id_organization, id_contract: c.id, currency: q.currency, amount, direction: q.party === "them" ? "increase" : "decrease", doc_date: b.date, document: q.number, reason: text(b.reason, 500) || q.number }).catch(giveBack)).ref;
		if (!D(amount).minus(q.amount).isZero()) await pool.query(`UPDATE ${T.q} SET amount = ? WHERE id = ?`, [amount, q.id]);
	} else if (q.status === "accepted" && q.settlement_ref) {
		await take();
		const [[s]] = await pool.query(`SELECT id FROM ${T.s} WHERE source = 'manual' AND source_ref = ?`, [`${q.settlement_ref}:a`]);
		if (s) await st.removeManual(req, s.id).catch(giveBack);
		// Після часткового визнання заявлена сума береться з розрахунку
		const calc = json(q.calc, null);
		if (calc && calc.lines) await pool.query(`UPDATE ${T.q} SET amount = ? WHERE id = ?`, [calc.lines.reduce((x, l) => x.plus(l.amount), D(0)).toFixed(4), q.id]);
	}
	await pool.query(`UPDATE ${T.q} SET status = ?, settlement_ref = ?, date_edit = NOW() WHERE id = ?`, [b.status, ref, q.id]);
	return { id: Number(q.id) };
}
async function removeClaim(req, id) {
	await ready();
	const { q } = await claimOf(req, id);
	if (q.status !== "draft") throw httpErr(409, "contracts.e.claim_state");
	await pool.query(`DELETE FROM ${T.q} WHERE id = ? AND status = 'draft'`, [q.id]);
	return {};
}
/** Дані для друку претензії */
async function claimPrint(req, id) {
	await ready();
	const { q, c } = await claimOf(req, id);
	const row = await require("./contracts").get(req, c.id);
	const seller = await require("../organizations/organizations").seller(c.id_organization, { currency: q.currency });
	return { claim: shapeClaim(q), contract: { number: row.number, date_sign: ymd(row.date_sign), title: row.title }, party: row.counterparty, seller };
}

/** Усе для картки договору */
async function forContract(id) {
	await ready();
	const [a] = await pool.query(`SELECT * FROM ${T.a} WHERE id_contract = ? ORDER BY date_from, id`, [id]);
	const [p] = await pool.query(`SELECT * FROM ${T.p} WHERE id_contract = ? ORDER BY id`, [id]);
	const [q] = await pool.query(`SELECT * FROM ${T.q} WHERE id_contract = ? ORDER BY date_claim DESC, id DESC`, [id]);
	return { addenda: a.map(shapeAddendum), penalties: p.map(shapePenalty), claims: q.map(shapeClaim) };
}
const hasAccepted = async (id) => (await ready(), Number((await pool.query(`SELECT COUNT(*) AS n FROM ${T.q} WHERE id_contract = ? AND status = 'accepted'`, [id]))[0][0].n) > 0);

module.exports = {
	EVENTS, PARTIES, MODES, CLAIM_STATUSES, FIELDS, ready, registerPenaltyLimit, forContract, hasAccepted, saveAddendum, activateAddendum, cancelAddendum, removeAddendum, applyDue, savePenalties, calculate, saveClaim, setClaim, removeClaim, claimPrint,
	_test: { cleanChanges, lateParts, charge },
};
