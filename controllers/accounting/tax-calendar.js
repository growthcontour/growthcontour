"use strict";

/**
 * Податковий календар організації (Облік → Податковий календар).
 *   Обов'язки: подання звітів, сплата податків, реєстрація податкових документів. Перелік, строки і суми дає пакет країни
 *   (sdk.taxCalendar.registerProvider), власні обов'язки додає користувач (джерело manual). Для кожного — законний і
 *   внутрішній строк, відповідальний, стан, планова і фактична сума, журнал змін строків, сум і станів.
 *
 *   Сплата: операції з грошима за статтями руху коштів податку закривають найстаріші обов'язки (FIFO). Звідси — сплачено,
 *   недоїмка (строк минув, не сплачено) і переплата за податком. Пеня і штраф — оцінка пакета країни за чинними правилами.
 *   Нагадування щодня: відповідальному — за вказану кількість днів до внутрішнього строку, керівнику — за день і після строку.
 *
 *   <prefix>tax_obligations       — обов'язки; ключ: організація + джерело + код + період
 *   <prefix>tax_obligations_log   — журнал змін
 *   <prefix>tax_calendar_settings — налаштування організації
 *
 * Провайдер країни: {
 *   items: async ({ org, year }) → [{ code, kind: report | pay | register, tax, period, date, date_original, amount, final, status, url, qty, title }],
 *   taxes: { код податку: { name: ключ тексту, items: [коди статей руху коштів], entities: [види організацій] } },
 *   penalty: async ({ org, row, tax, amount, due, parts: [{ date, amount }], today }) → { fine, interest }
 * }
 * Право accounting.taxes: view — перегляд; edit — зміни, власні обов'язки, налаштування; delete — видалення власних.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	o: `\`${P}tax_obligations\``, l: `\`${P}tax_obligations_log\``, s: `\`${P}tax_calendar_settings\``,
	org: `\`${P}organizations\``, ops: `\`${P}money_operations\``, it: `\`${P}money_cashflow_items\``, u: `\`${P}users\``,
};
const { D } = money;
const KINDS = ["report", "pay", "register", "other"];
/** Стани: для сплати part / paid визначаються за операціями, для звітів — за станом звіту в пакеті */
const STATUSES = ["planned", "prepared", "signed", "sent", "accepted", "rejected", "part", "paid", "not_needed"];
const CLOSED = ["sent", "accepted", "paid", "not_needed"];
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const pad = (n) => String(n).padStart(2, "0");
const ymd = (v) => (!v ? null : v instanceof Date ? `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}` : String(v).slice(0, 10));
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const today = () => require("../finance/settlements").today();
const json = (v, def) => {
	if (v === null || v === undefined || v === "") return def;
	if (typeof v === "object") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		return def;
	}
};

/* ═══ Провайдери країн ═══ */
const PROVIDERS = new Map();
function registerProvider(country, p) {
	if (!/^[A-Z]{2}$/.test(String(country || "")) || !p || typeof p.items !== "function") throw new Error("Bad tax calendar provider " + country);
	PROVIDERS.set(country, { taxes: {}, ...p });
}
const providerOf = (org) => PROVIDERS.get(String(org.country || "").toUpperCase()) || null;
/** Податки, що стосуються організації: [код, опис] (entities — види організацій; без нього — усі) */
const taxesOf = (org, p) => (p ? Object.entries(p.taxes).filter(([, d]) => !d.entities || d.entities.includes(org.entity_type)) : []);
const sourceOf = (org) => String(org.country || "").toLowerCase();

let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await require("./tax").ready();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.o} (
				id INT UNSIGNED NOT NULL AUTO_INCREMENT,
				id_organization INT UNSIGNED NOT NULL,
				source VARCHAR(16) NOT NULL COMMENT 'країна пакета або manual',
				code VARCHAR(64) NOT NULL,
				kind VARCHAR(12) NOT NULL COMMENT 'report, pay, register, other',
				tax VARCHAR(32) NOT NULL DEFAULT '' COMMENT 'податок пакета; для зіставлення зі сплатою',
				title VARCHAR(255) NOT NULL DEFAULT '' COMMENT 'ключ тексту пакета або назва власного обов''язку',
				period VARCHAR(16) NOT NULL DEFAULT '' COMMENT 'YYYY, YYYY-MM, YYYY-Qn',
				plan_year SMALLINT UNSIGNED NOT NULL,
				date_due DATE NOT NULL COMMENT 'законний строк',
				date_original DATE NULL COMMENT 'строк до перенесення з вихідного',
				date_internal DATE NULL COMMENT 'внутрішній строк; NULL — за налаштуванням',
				status VARCHAR(12) NOT NULL DEFAULT 'planned',
				status_manual TINYINT(1) NOT NULL DEFAULT 0,
				amount_plan DECIMAL(18,2) NULL,
				amount_final TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'сума з поданого звіту, а не оцінка',
				amount_manual TINYINT(1) NOT NULL DEFAULT 0,
				amount_fact DECIMAL(18,2) NOT NULL DEFAULT 0,
				date_fact DATE NULL COMMENT 'остання сплата',
				fine DECIMAL(18,2) NOT NULL DEFAULT 0 COMMENT 'штраф, оцінка',
				interest DECIMAL(18,2) NOT NULL DEFAULT 0 COMMENT 'пеня, оцінка',
				qty INT UNSIGNED NULL,
				id_responsible INT UNSIGNED NULL,
				url VARCHAR(255) NULL,
				note VARCHAR(500) NULL,
				date_add DATETIME NOT NULL,
				date_edit DATETIME NOT NULL,
				PRIMARY KEY (id),
				UNIQUE KEY uq_obligation (id_organization, source, code, period),
				KEY idx_due (id_organization, date_due),
				KEY idx_status (status, date_due)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Податковий календар: обов''язки організацій'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.l} (
				id INT UNSIGNED NOT NULL AUTO_INCREMENT,
				id_obligation INT UNSIGNED NOT NULL,
				field VARCHAR(16) NOT NULL COMMENT 'date_due, date_internal, amount, status, responsible',
				value_old VARCHAR(64) NULL,
				value_new VARCHAR(64) NULL,
				id_user INT UNSIGNED NULL COMMENT 'NULL — система або пакет країни',
				date_add DATETIME NOT NULL,
				PRIMARY KEY (id),
				KEY idx_obligation (id_obligation)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Податковий календар: журнал змін'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.s} (
				id_organization INT UNSIGNED NOT NULL,
				date_start DATE NOT NULL COMMENT 'обов''язки зі строком від цієї дати',
				internal_days TINYINT UNSIGNED NOT NULL DEFAULT 2 COMMENT 'внутрішній строк — за N днів до законного',
				remind_days VARCHAR(64) NOT NULL DEFAULT '7,3,1,0',
				id_responsible INT UNSIGNED NULL,
				id_manager INT UNSIGNED NULL,
				opening JSON NULL COMMENT 'податок → сальдо на дату початку: плюс — переплата, мінус — борг',
				date_edit DATETIME NOT NULL,
				PRIMARY KEY (id_organization)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Податковий календар: налаштування організацій'`);
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

/* ═══ Розрахунки без бази ═══ */
/** Внутрішній строк: за N днів до законного, з вихідного — на попередню п'ятницю */
function internalDate(due, days) {
	let d = addDays(due, -Math.max(0, Number(days) || 0));
	const w = new Date(d + "T00:00:00Z").getUTCDay();
	if (d !== due && (w === 0 || w === 6)) d = addDays(d, w === 6 ? -1 : -2);
	return d;
}

/**
 * Рознести сплату за обов'язками: найстаріший строк — першим. obligations: [{ id, due, amount }], payments: [{ date, amount }]
 * (повернення з бюджету — від'ємна сума), opening: сальдо на початок (+ переплата, − борг).
 * → { by: Map(id → { paid, last, parts }), debt, overpaid, paid }
 */
function allocate(obligations, payments, opening, day) {
	const queue = [];
	const op = D(opening || 0);
	const start = payments.length ? payments.map((p) => p.date).sort()[0] : day;
	if (op.sign() > 0) queue.push({ date: start, amount: op });
	const sorted = payments.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
	let total = D(0);
	for (const p of sorted) {
		const a = D(p.amount);
		total = total.plus(a);
		if (a.sign() > 0) queue.push({ date: p.date, amount: a });
		else {
			// Повернення з бюджету зменшує останні сплати
			let rest = a.neg();
			for (let i = queue.length - 1; i >= 0 && rest.sign() > 0; i--) {
				const cut = money.min(rest, queue[i].amount);
				queue[i].amount = queue[i].amount.minus(cut);
				rest = rest.minus(cut);
			}
		}
	}
	const list = obligations.filter((o) => o.amount !== null && D(o.amount).sign() > 0).sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : a.id - b.id));
	if (op.sign() < 0) list.unshift({ id: null, due: "0000-01-01", amount: op.neg() });
	const by = new Map();
	let debt = D(0);
	let i = 0;
	for (const o of list) {
		let need = D(o.amount);
		const parts = [];
		while (need.sign() > 0 && i < queue.length) {
			const take = money.min(need, queue[i].amount);
			if (take.sign() > 0) {
				parts.push({ date: queue[i].date, amount: take.toFixed(2) });
				need = need.minus(take);
				queue[i].amount = queue[i].amount.minus(take);
			}
			if (queue[i].amount.sign() <= 0) i++;
		}
		if (o.due < day) debt = debt.plus(need);
		if (o.id !== null) by.set(o.id, { paid: D(o.amount).minus(need).toFixed(2), last: parts.length ? parts[parts.length - 1].date : null, parts });
	}
	const overpaid = queue.reduce((s, q) => s.plus(q.amount), D(0));
	return { by, debt: debt.toFixed(2), overpaid: overpaid.toFixed(2), paid: total.toFixed(2) };
}

/** Стан сплати за сумами: сума з поданого звіту 0 або менше — платити нічого */
function payStatus(amount, final, paid) {
	if (amount === null || amount === undefined) return "planned";
	const a = D(amount);
	if (a.sign() <= 0) return final ? "not_needed" : "planned";
	const p = D(paid || 0);
	return p.gte(a) ? "paid" : p.sign() > 0 ? "part" : "planned";
}

/** День нагадування: за N днів до внутрішнього строку; після законного строку — щодня перший тиждень, далі щотижня */
function remindOn(row, day, days) {
	const diff = (a, b) => Math.round((Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86400000);
	const late = diff(day, row.date_due);
	if (late > 0) return late <= 7 || late % 7 === 0;
	return days.includes(diff(row.internal, day)) || late === 0;
}
const parseDays = (v) => [...new Set(String(v || "").split(/[,;\s]+/).filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 90))].sort((a, b) => b - a);

/* ═══ Доступ і налаштування ═══ */
async function orgOf(req, id) {
	const list = await require("../organizations/organizations").options(req);
	const o = list.find((x) => Number(x.id) === Number(id));
	if (!o) throw httpErr(403, "taxcal.e.organization");
	return { ...o, id: Number(o.id) };
}
async function settingsOf(org) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.s} WHERE id_organization = ?`, [org.id]);
	const resp = await require("../organizations/organizations").responsiblesOn(org.id, today());
	const auto = (roles) => roles.map((k) => resp[k] && resp[k].id_user).find(Boolean) || null;
	const s = {
		date_start: r ? ymd(r.date_start) : `${today().slice(0, 7)}-01`,
		internal_days: r ? Number(r.internal_days) : 2,
		remind_days: r ? r.remind_days : "7,3,1,0",
		id_responsible: r && r.id_responsible ? Number(r.id_responsible) : null,
		id_manager: r && r.id_manager ? Number(r.id_manager) : null,
		opening: r ? json(r.opening, {}) : {},
	};
	s.responsible = s.id_responsible || auto(["tax_specialist", "chief_accountant", "accountant", "director"]);
	s.manager = s.id_manager || auto(["director"]);
	if (!r) await pool.query(`INSERT IGNORE INTO ${T.s} (id_organization, date_start, date_edit) VALUES (?, ?, NOW())`, [org.id, s.date_start]);
	return s;
}
async function saveSettings(req, b) {
	await ready();
	const org = await orgOf(req, b.id_organization);
	if (!isDate(b.date_start)) throw httpErr(400, "taxcal.e.date");
	const days = parseDays(b.remind_days);
	if (!days.length) throw httpErr(400, "taxcal.e.days");
	const opening = {};
	const p = providerOf(org);
	for (const x of b.opening || []) {
		if (!p || !p.taxes[x.tax]) throw httpErr(400, "taxcal.e.tax");
		if (!money.isNumeric(String(x.amount).replace(",", "."))) throw httpErr(400, "taxcal.e.amount");
		const a = D(String(x.amount).replace(",", ".")).round(2);
		if (!a.isZero()) opening[x.tax] = a.toFixed(2);
	}
	for (const id of [b.id_responsible, b.id_manager]) await assertUser(id);
	await pool.query(
		`INSERT INTO ${T.s} (id_organization, date_start, internal_days, remind_days, id_responsible, id_manager, opening, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
		 ON DUPLICATE KEY UPDATE date_start = VALUES(date_start), internal_days = VALUES(internal_days), remind_days = VALUES(remind_days), id_responsible = VALUES(id_responsible), id_manager = VALUES(id_manager), opening = VALUES(opening), date_edit = NOW()`,
		[org.id, b.date_start, Math.min(30, Number(b.internal_days) || 0), days.join(","), Number(b.id_responsible) || null, Number(b.id_manager) || null, JSON.stringify(opening)]
	);
	return {};
}
async function assertUser(id) {
	if (!Number(id)) return;
	const [[u]] = await pool.query(`SELECT id FROM ${T.u} WHERE id = ?`, [Number(id)]);
	if (!u) throw httpErr(400, "taxcal.e.user");
}

/* ═══ Синхронізація ═══ */
const logRow = (id, field, a, b, user = null) => pool.query(`INSERT INTO ${T.l} (id_obligation, field, value_old, value_new, id_user, date_add) VALUES (?, ?, ?, ?, ?, NOW())`, [id, field, a === null || a === undefined ? null : String(a), b === null || b === undefined ? null : String(b), user]);

/** Обов'язки року з пакета країни: нові додаються, строки й суми оновлюються із записом у журнал, зайві (режим змінено) зникають */
async function syncYear(org, year, s) {
	const p = providerOf(org);
	if (!p) return;
	const source = sourceOf(org);
	const items = (await p.items({ org, year })).filter((x) => x.date >= s.date_start);
	const [rows] = await pool.query(`SELECT * FROM ${T.o} WHERE id_organization = ? AND source = ? AND plan_year = ?`, [org.id, source, year]);
	const have = new Map(rows.map((r) => [`${r.code}|${r.period}`, r]));
	const seen = new Set();
	for (const x of items) {
		const k = `${x.code}|${x.period}`;
		if (seen.has(k)) continue;
		seen.add(k);
		const amount = x.amount === null || x.amount === undefined ? null : D(x.amount).toFixed(2);
		const status = STATUSES.includes(x.status) ? x.status : "planned";
		const cur = have.get(k);
		if (!cur) {
			await pool.query(
				`INSERT IGNORE INTO ${T.o} (id_organization, source, code, kind, tax, title, period, plan_year, date_due, date_original, status, amount_plan, amount_final, qty, url, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
				[org.id, source, x.code, x.kind, x.tax || "", x.title || "", x.period, year, x.date, x.date_original || null, status, amount, x.final ? 1 : 0, x.qty || null, x.url || null]
			);
			continue;
		}
		const set = {};
		if (ymd(cur.date_due) !== x.date) {
			set.date_due = x.date;
			await logRow(cur.id, "date_due", ymd(cur.date_due), x.date);
		}
		if ((ymd(cur.date_original) || null) !== (x.date_original || null)) set.date_original = x.date_original || null;
		if (!cur.amount_manual) {
			const old = cur.amount_plan === null ? null : D(cur.amount_plan).toFixed(2);
			if (old !== amount) {
				set.amount_plan = amount;
				// Оцінка змінюється щодня разом з доходом — у журнал лише суми з поданих звітів
				if (x.final || cur.amount_final) await logRow(cur.id, "amount", old, amount);
			}
			if (Number(cur.amount_final) !== (x.final ? 1 : 0)) set.amount_final = x.final ? 1 : 0;
		}
		if (x.kind !== "pay" && !cur.status_manual && cur.status !== status) {
			set.status = status;
			await logRow(cur.id, "status", cur.status, status);
		}
		if ((cur.qty === null ? null : Number(cur.qty)) !== (x.qty || null)) set.qty = x.qty || null;
		if ((cur.url || null) !== (x.url || null)) set.url = x.url || null;
		if (Object.keys(set).length) await pool.query(`UPDATE ${T.o} SET ?, date_edit = NOW() WHERE id = ?`, [set, cur.id]);
	}
	const gone = rows.filter((r) => !seen.has(`${r.code}|${r.period}`) && !r.status_manual && !r.amount_manual && !r.note);
	if (gone.length) {
		const ids = gone.map((r) => r.id);
		await pool.query(`DELETE FROM ${T.l} WHERE id_obligation IN (?)`, [ids]);
		await pool.query(`DELETE FROM ${T.o} WHERE id IN (?)`, [ids]);
	}
}

/** Сплата податків з операцій: { податок: [{ date, amount }] } у валюті організації */
async function payments(org, p, from) {
	const taxOf = new Map();
	for (const [tax, d] of taxesOf(org, p)) for (const i of d.items || []) taxOf.set(i, tax);
	const out = new Map();
	if (!taxOf.size) return out;
	const [rows] = await pool.query(
		`SELECT i.code, m.type, DATE_FORMAT(m.op_date, '%Y-%m-%d') AS d, m.amount, m.currency FROM ${T.ops} m JOIN ${T.it} i ON i.id = m.id_cashflow_item
		  WHERE m.id_organization = ? AND m.status = 'posted' AND m.type IN ('payment', 'receipt') AND i.code IN (?) AND m.op_date >= ? ORDER BY m.op_date, m.id`,
		[org.id, [...taxOf.keys()], from]
	);
	for (const r of rows) {
		let amount = D(r.amount);
		if (r.currency !== org.base_currency) amount = (await require("../finance/rates").convert(amount.toString(), r.currency, org.base_currency, r.d)).amount;
		const tax = taxOf.get(r.code);
		if (!out.has(tax)) out.set(tax, []);
		out.get(tax).push({ date: r.d, amount: (r.type === "payment" ? amount : amount.neg()).toString() });
	}
	return out;
}

/** Рознести сплату й оновити стани, недоїмку, пеню та штраф. Повертає підсумки за податками */
async function settle(org, s) {
	const p = providerOf(org);
	const day = today();
	const totals = [];
	if (!p) return totals;
	const paid = await payments(org, p, s.date_start);
	const [rows] = await pool.query(`SELECT * FROM ${T.o} WHERE id_organization = ? AND source = ? AND kind = 'pay' AND date_due >= ? ORDER BY date_due, id`, [org.id, sourceOf(org), s.date_start]);
	for (const [tax, def] of taxesOf(org, p)) {
		const own = rows.filter((r) => r.tax === tax);
		const pays = paid.get(tax) || [];
		if (!own.length && !pays.length && !s.opening[tax]) continue;
		// Відзначене вручну як непотрібне не бере участі в рознесенні
		const active = own.filter((r) => !(r.status_manual && r.status === "not_needed"));
		const a = allocate(active.map((r) => ({ id: r.id, due: ymd(r.date_due), amount: r.amount_plan })), pays, s.opening[tax], day);
		let fines = D(0);
		for (const r of own) {
			const x = a.by.get(r.id) || { paid: "0.00", last: null, parts: [] };
			let est = { fine: "0", interest: "0" };
			const due = ymd(r.date_due);
			if (r.amount_plan !== null && D(r.amount_plan).sign() > 0 && active.includes(r) && p.penalty && (due < day || x.parts.some((q) => q.date > due)))
				est = await p.penalty({ org, row: r, tax, amount: D(r.amount_plan).toFixed(2), due, parts: x.parts, today: day });
			fines = fines.plus(est.fine || 0).plus(est.interest || 0);
			const status = r.status_manual ? r.status : payStatus(r.amount_plan, r.amount_final, x.paid);
			const set = { amount_fact: x.paid, date_fact: x.last, fine: D(est.fine || 0).toFixed(2), interest: D(est.interest || 0).toFixed(2), status };
			if (D(r.amount_fact).toFixed(2) !== set.amount_fact || ymd(r.date_fact) !== set.date_fact || D(r.fine).toFixed(2) !== set.fine || D(r.interest).toFixed(2) !== set.interest || r.status !== status) {
				if (r.status !== status) await logRow(r.id, "status", r.status, status);
				await pool.query(`UPDATE ${T.o} SET ?, date_edit = NOW() WHERE id = ?`, [set, r.id]);
			}
		}
		totals.push({ tax, name: def.name, paid: a.paid, debt: a.debt, overpaid: a.overpaid, penalty: fines.toFixed(2) });
	}
	return totals;
}

const running = new Map(); // організація → синхронізація, що триває
function sync(org, years) {
	const prev = running.get(org.id) || Promise.resolve();
	const job = prev
		.catch(() => {})
		.then(async () => {
			await require("../finance/money").ready();
			const s = await settingsOf(org);
			for (const y of years) await syncYear(org, y, s);
			return { settings: s, totals: await settle(org, s) };
		});
	running.set(org.id, job);
	const done = () => running.get(org.id) === job && running.delete(org.id);
	job.then(done, done);
	return job;
}

/* ═══ Список ═══ */
const shape = (r, s, day) => {
	const due = ymd(r.date_due);
	const internal = ymd(r.date_internal) || internalDate(due, s.internal_days);
	const open = !CLOSED.includes(r.status);
	return {
		id: Number(r.id), source: r.source, code: r.code, kind: r.kind, tax: r.tax, title: r.title, period: r.period.split(":")[0], date_due: due, date_original: ymd(r.date_original), internal,
		internal_set: !!r.date_internal, status: r.status, status_manual: !!r.status_manual, amount_plan: r.amount_plan === null ? null : D(r.amount_plan).toFixed(2), amount_final: !!r.amount_final, amount_manual: !!r.amount_manual,
		amount_fact: D(r.amount_fact).toFixed(2), date_fact: ymd(r.date_fact), fine: D(r.fine).toFixed(2), interest: D(r.interest).toFixed(2), qty: r.qty === null ? null : Number(r.qty),
		id_responsible: r.id_responsible ? Number(r.id_responsible) : null, url: r.url || "", note: r.note || "", open, overdue: open && due < day, soon: open && due >= day && internal <= addDays(day, 3),
	};
};
async function list(req, b) {
	await ready();
	const org = await orgOf(req, b.id_organization);
	const year = Number(b.year);
	if (!(year >= 2000 && year <= 2100)) throw httpErr(400, "taxcal.e.date");
	const { settings, totals } = await sync(org, [year - 1, year]);
	const [rows] = await pool.query(`SELECT * FROM ${T.o} WHERE id_organization = ? AND date_due BETWEEN ? AND ? ORDER BY date_due, kind DESC, id`, [org.id, `${year}-01-01`, `${year}-12-31`]);
	const p = providerOf(org);
	return { rows: rows.map((r) => shape(r, settings, today())), totals, settings, currency: org.base_currency, provider: !!p, taxes: taxesOf(org, p).map(([code, d]) => ({ code, name: d.name })) };
}
async function log(req, id) {
	await ready();
	const o = await rowOf(req, id);
	const [rows] = await pool.query(`SELECT l.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name FROM ${T.l} l LEFT JOIN ${T.u} u ON u.id = l.id_user WHERE l.id_obligation = ? ORDER BY l.id DESC LIMIT 200`, [o.id]);
	return { rows: rows.map((r) => ({ field: r.field, value_old: r.value_old, value_new: r.value_new, user: r.user_name || "", date: r.date_add })) };
}
async function rowOf(req, id) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.o} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "taxcal.e.not_found");
	await orgOf(req, r.id_organization);
	return r;
}

const amountOf = (v) => {
	const s = String(v === null || v === undefined ? "" : v).trim().replace(/\s/g, "").replace(",", ".");
	if (!s) return null;
	if (!money.isNumeric(s) || D(s).sign() < 0) throw httpErr(400, "taxcal.e.amount");
	return D(s).round(2).toFixed(2);
};
/** Зміна обов'язку або власний обов'язок. Порожній стан чи сума — знову автоматично */
async function save(req, b) {
	await ready();
	const user = Number(req.user.userId || req.user.id) || null;
	await assertUser(b.id_responsible);
	if (b.date_internal && !isDate(b.date_internal)) throw httpErr(400, "taxcal.e.date");
	if (b.status && !STATUSES.includes(b.status)) throw httpErr(400, "taxcal.e.status");
	const common = { id_responsible: Number(b.id_responsible) || null, date_internal: b.date_internal || null, note: String(b.note || "").trim().slice(0, 500) || null };
	const cur = Number(b.id) ? await rowOf(req, b.id) : null;
	const manual = !cur || cur.source === "manual";
	const plan = amountOf(b.amount_plan);
	let set = { ...common };
	if (manual) {
		if (!isDate(b.date_due)) throw httpErr(400, "taxcal.e.date");
		const title = String(b.title || "").trim().slice(0, 255);
		if (!title) throw httpErr(400, "taxcal.e.title");
		const kind = KINDS.includes(b.kind) ? b.kind : "other";
		const fact = kind === "pay" ? amountOf(b.amount_fact) || "0.00" : "0.00";
		set = {
			...set, title, kind, date_due: b.date_due, period: String(b.period || "").trim().slice(0, 16), plan_year: Number(b.date_due.slice(0, 4)),
			amount_plan: plan, amount_final: 1, amount_manual: 1, amount_fact: fact, status_manual: b.status ? 1 : 0, status: b.status || (kind === "pay" ? payStatus(plan, false, fact) : "planned"),
		};
	} else {
		set.status_manual = b.status ? 1 : 0;
		if (b.status) set.status = b.status;
		else if (cur.status_manual) set.status = "planned";
		set.amount_manual = plan === null ? 0 : 1;
		if (plan !== null) (set.amount_plan = plan), (set.amount_final = 1);
	}
	if (common.date_internal && common.date_internal > (set.date_due || ymd(cur.date_due))) throw httpErr(400, "taxcal.e.internal");
	if (!cur) {
		const org = await orgOf(req, b.id_organization);
		const [r] = await pool.query(`INSERT INTO ${T.o} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...set, id_organization: org.id, source: "manual", code: `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}` }]);
		return { id: r.insertId };
	}
	const changes = [["date_due", ymd(cur.date_due), set.date_due], ["date_internal", ymd(cur.date_internal), set.date_internal], ["amount", cur.amount_plan === null ? null : D(cur.amount_plan).toFixed(2), set.amount_plan], ["status", cur.status, set.status], ["responsible", cur.id_responsible ? Number(cur.id_responsible) : null, set.id_responsible]];
	for (const [f, a, n] of changes) if (n !== undefined && (a || null) !== (n || null)) await logRow(cur.id, f, a, n, user);
	await pool.query(`UPDATE ${T.o} SET ?, date_edit = NOW() WHERE id = ?`, [set, cur.id]);
	return { id: Number(cur.id) };
}
async function remove(req, id) {
	await ready();
	const r = await rowOf(req, id);
	if (r.source !== "manual") throw httpErr(409, "taxcal.e.auto");
	await pool.query(`DELETE FROM ${T.l} WHERE id_obligation = ?`, [r.id]);
	await pool.query(`DELETE FROM ${T.o} WHERE id = ?`, [r.id]);
	return {};
}

/** Несплачені податки для платіжного календаря: [{ org, date, amount, item, title, period, currency }]; orgs — null: усі */
async function unpaid(orgs, to) {
	await ready();
	const [rows] = await pool.query(
		`SELECT o.*, g.country, g.base_currency FROM ${T.o} o JOIN ${T.org} g ON g.id = o.id_organization WHERE o.kind = 'pay' AND o.status IN ('planned', 'part') AND o.amount_plan > o.amount_fact AND o.date_due <= ?${orgs ? " AND o.id_organization IN (?)" : ""} ORDER BY o.date_due`,
		orgs ? [to, orgs] : [to]
	);
	return rows.map((r) => {
		const p = r.source === "manual" ? null : providerOf(r);
		const def = p && p.taxes[r.tax];
		return { org: Number(r.id_organization), date: ymd(r.date_due), amount: D(r.amount_plan).minus(r.amount_fact).toFixed(2), item: (def && def.items && def.items[0]) || "taxes", title: r.title, manual: r.source === "manual", period: r.period.split(":")[0], currency: r.base_currency };
	});
}

/** Незавершені обов'язки кількох організацій зі строком до дати включно, разом з простроченими (для робочого стола) */
async function upcoming(orgs, to) {
	await ready();
	if (!orgs.length) return [];
	const [rows] = await pool.query(`SELECT o.*, g.base_currency FROM ${T.o} o JOIN ${T.org} g ON g.id = o.id_organization WHERE o.id_organization IN (?) AND o.status NOT IN (?) AND o.date_due <= ? ORDER BY o.date_due, o.kind DESC, o.id LIMIT 200`, [orgs, CLOSED, to]);
	const settings = new Map();
	for (const id of new Set(rows.map((r) => Number(r.id_organization)))) settings.set(id, await settingsOf({ id }));
	const day = today();
	return rows.map((r) => ({ ...shape(r, settings.get(Number(r.id_organization)), day), id_organization: Number(r.id_organization), currency: r.base_currency }));
}

/* ═══ Щоденне оновлення і нагадування ═══ */
async function daily() {
	await ready();
	const day = today();
	const year = Number(day.slice(0, 4));
	const t = (k, v) => require("../../config/i18n/i18n").__({ phrase: k, locale: process.env.APP_LOCALE || "uk" }, v || {});
	const [orgs] = await pool.query(`SELECT id, name_short, country, base_currency, entity_type FROM ${T.org} WHERE status IN ('active', 'liquidation')`);
	const [own] = await pool.query(`SELECT DISTINCT id_organization FROM ${T.o}`);
	const has = new Set(own.map((r) => Number(r.id_organization)));
	let sent = 0;
	for (const o of orgs) {
		const org = { ...o, id: Number(o.id) };
		if (!providerOf(org) && !has.has(org.id)) continue;
		try {
			const { settings } = await sync(org, day.slice(5, 7) === "12" ? [year - 1, year, year + 1] : [year - 1, year]);
			const days = parseDays(settings.remind_days);
			const [rows] = await pool.query(`SELECT * FROM ${T.o} WHERE id_organization = ? AND status NOT IN (?) AND date_due <= ? ORDER BY date_due`, [org.id, CLOSED, addDays(day, 125)]);
			const inbox = new Map();
			const put = (user, r) => user && (inbox.has(user) || inbox.set(user, new Map()), inbox.get(user).set(r.id, r));
			for (const raw of rows) {
				const r = shape(raw, settings, day);
				if (!remindOn(r, day, days)) continue;
				put(r.id_responsible || settings.responsible, r);
				if (r.date_due <= addDays(day, 1)) put(settings.manager, r);
			}
			for (const [user, map] of inbox) {
				const l = [...map.values()];
				const late = l.filter((r) => r.overdue).length;
				const line = (r) => `${r.date_due.split("-").reverse().join(".")} ${r.source === "manual" ? r.title : t(r.title, { n: r.qty || "" })}${r.period ? ` (${r.period})` : ""}${r.kind === "pay" && r.amount_plan ? `: ${D(r.amount_plan).minus(r.amount_fact).toFixed(2)} ${org.base_currency}` : ""}`;
				await require("../notifications").notify({
					type: "finance", channels: ["inapp", "webpush"], audience: { user }, key: `taxcal_${org.id}_${day}_${user}`, priority: late ? 8 : 5,
					payload: { title: t(late ? "taxcal.n_late" : "taxcal.n_soon", { org: org.name_short, n: l.length }), message: l.slice(0, 6).map(line).join("; ") + (l.length > 6 ? ` +${l.length - 6}` : ""), url: `/finance/tax-calendar/?org=${org.id}`, date: new Date().toISOString() },
				});
				sent++;
			}
		} catch (e) {
			require("../../logging/logging").error(e);
		}
	}
	return { sent };
}

module.exports = { KINDS, STATUSES, ready, registerProvider, list, log, save, remove, saveSettings, unpaid, upcoming, daily, _test: { internalDate, allocate, payStatus, remindOn, parseDays } };
