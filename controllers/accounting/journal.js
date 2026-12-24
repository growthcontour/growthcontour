"use strict";

/**
 * Журнал проводок і підсумки (етап L4 облікового ядра).
 *
 *   <prefix>accounting_journal   — операція (шапка): книга, номер (без пропусків, послідовність "journal"), дата обліку,
 *                                  дата документа, період, джерело (source_type / source_id / source_ref — ключ
 *                                  ідемпотентності в книзі), вид операції, опис, статус draft / pending / posted / reversed,
 *                                  сторно (reversal_of / reversed_by), автор / погоджувач, ланцюжок хешів (prev_hash → hash)
 *   <prefix>accounting_entries   — проводки операції: Дт / Кт рахунки, сума у валюті книги, валюта / сума у валюті / курс,
 *                                  кількість, виміри dt1..dt5 / ct1..ct5 (за слотами вимірів рахунку), коментар
 *   <prefix>accounting_balances  — підсумки за місяць: книга × рахунок × місяць × валюта × виміри → обороти Дт / Кт
 *                                  (сума, у валюті, кількість); залишок на дату = сума оборотів до неї
 *
 * Лише додавання: проведену операцію не змінюють і не видаляють — виправлення лише сторно (червоне: ті самі рахунки
 * з протилежним знаком) датою сторно. Кожна проведена операція книги містить хеш попередньої — verify() показує
 * розрив ланцюжка, якщо хтось змінив дані в базі.
 *
 * Для модулів (L5 — правила проведення):
 *   await journal.post(req, { id_organization, id_ledger?, date_op, date_doc?, source_type, source_id, source_ref,
 *     op_type, description, lines: [{ dt, ct (код або id рахунку), amount, currency?, amount_cur?, rate?, qty?,
 *     dt_dims: { <код виміру>: id }, ct_dims: {...}, comment? }] }, { conn? })   → { id, number, existed? }
 *   await journal.reverse(req, id, { date })                                     → { id, number }
 *   await journal.reverseBySource(req, { id_ledger | id_organization, source_ref, date })
 *
 * Типові операції (<prefix>accounting_templates): шаблон рядків ручної операції за планом рахунків — рахунки, виміри, суми як
 * формули з параметрами шаблону і нормативами param(). Застосування рахує рядки й відкриває їх у формі ручної операції.
 *
 * Ручні операції: чернетка → (погодження, якщо увімкнено в налаштуваннях) → проведено.
 * Право accounting.journal: view; add — ручні чернетки; edit — проведення, погодження, сторно; delete — видалення чернеток.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	j: `\`${P}accounting_journal\``,
	e: `\`${P}accounting_entries\``,
	b: `\`${P}accounting_balances\``,
	led: `\`${P}accounting_ledgers\``,
	acc: `\`${P}accounting_accounts\``,
	ad: `\`${P}accounting_accounts_dimensions\``,
	dt: `\`${P}accounting_dimension_types\``,
	set: `\`${P}finance_settings\``,
	org: `\`${P}organizations\``,
	tpl: `\`${P}accounting_templates\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const me = (req) => (req && req.user ? Number(req.user.userId || req.user.id) || null : null);
const MAX_LINES = 1000;
const SLOTS = [1, 2, 3, 4, 5];

/* ═══ Права ═══ */
const PAGE = "accounting.journal";
const PAGE_NAMES = { en: "Journal entries", uk: "Журнал проводок", de: "Buchungsjournal", es: "Libro diario", fr: "Journal des écritures", it: "Libro giornale", pl: "Dziennik księgowań", nl: "Journaalposten", pt: "Diário de lançamentos", ja: "仕訳帳", ko: "분개장", zh: "凭证日记账" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./periods").ready();
			await require("./charts").ready();
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) {
				const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
				await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 4)`, [PAGE, parent ? parent.id : null]);
				[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
				if (page) {
					const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
					for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
					await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
					try {
						require("../authorization/authorization").invalidatePermissions();
					} catch {}
				}
			}
			// Рік і книгу не можна видалити, якщо є проводки
			require("./periods").setEntriesCheck(async (idOrg, from, to, idLedger) => {
				const where = ["id_organization = ?", "status IN ('posted', 'reversed')"];
				const params = [idOrg];
				if (from) (where.push("date_op >= ?"), params.push(from));
				if (to) (where.push("date_op <= ?"), params.push(to));
				if (idLedger) (where.push("id_ledger = ?"), params.push(idLedger));
				const [[r]] = await pool.query(`SELECT 1 AS x FROM ${T.j} WHERE ${where.join(" AND ")} LIMIT 1`, params);
				return !!r;
			});
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "journal.e.forbidden");
}
const canDo = (req, action) => {
	try {
		return !!req && !!req.user && require("../authorization/authorization").hasPermission(req, PAGE, action);
	} catch (e) {
		return false;
	}
};

/* ═══ Налаштування ═══ */
async function getSettings() {
	const [[r]] = await pool.query(`SELECT value FROM ${T.set} WHERE setting_key = 'accounting'`).catch(() => [[null]]);
	let v = {};
	try {
		v = r ? (typeof r.value === "string" ? JSON.parse(r.value) : r.value) || {} : {};
	} catch (e) {}
	return { manual_approval: !!v.manual_approval, four_eyes: !!v.four_eyes };
}
async function saveSettings(b, idUser) {
	const [[r]] = await pool.query(`SELECT value FROM ${T.set} WHERE setting_key = 'accounting'`).catch(() => [[null]]);
	let v = {};
	try {
		v = r ? (typeof r.value === "string" ? JSON.parse(r.value) : r.value) || {} : {};
	} catch (e) {}
	v.manual_approval = !!b.manual_approval;
	v.four_eyes = !!b.four_eyes;
	await pool.query(`INSERT INTO ${T.set} (setting_key, value, id_user, date_edit) VALUES ('accounting', ?, ?, NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value), id_user = VALUES(id_user), date_edit = NOW()`, [JSON.stringify(v), idUser || null]);
	return getSettings();
}

/* ═══ Книга і рахунки ═══ */
async function ledgerFor(q, idOrg, idLedger) {
	const [[l]] = idLedger
		? await q.query(`SELECT * FROM ${T.led} WHERE id = ? AND id_organization = ?`, [Number(idLedger), Number(idOrg)])
		: await q.query(`SELECT * FROM ${T.led} WHERE id_organization = ? AND is_primary = 1`, [Number(idOrg)]);
	if (!l) throw httpErr(400, "journal.e.no_ledger");
	if (!l.active) throw httpErr(400, "journal.e.ledger_inactive");
	if (!l.id_chart) throw httpErr(400, "journal.e.no_chart");
	return l;
}

/** Рахунки плану з вимірами (кеш на запит) */
async function chartAccounts(q, idChart) {
	const [accs] = await q.query(`SELECT a.*, (SELECT COUNT(*) FROM ${T.acc} c WHERE c.id_parent = a.id) AS children FROM ${T.acc} a WHERE a.id_chart = ?`, [idChart]);
	const [dims] = await q.query(
		`SELECT d.id_account, d.slot, d.required, t.id AS id_type, t.code, t.kind, t.is_system, t.name FROM ${T.ad} d JOIN ${T.dt} t ON t.id = d.id_type JOIN ${T.acc} a ON a.id = d.id_account WHERE a.id_chart = ? ORDER BY d.slot`,
		[idChart]
	);
	const byId = new Map();
	const byCode = new Map();
	for (const a of accs) {
		const x = { ...a, id: Number(a.id), group: Number(a.children) > 0, dims: [] };
		byId.set(x.id, x);
		byCode.set(String(a.code), x);
	}
	for (const d of dims) {
		const a = byId.get(Number(d.id_account));
		if (a) a.dims.push({ slot: Number(d.slot), required: !!d.required, id_type: Number(d.id_type), code: d.code, kind: d.kind, is_system: !!d.is_system, name: d.name });
	}
	return { byId, byCode };
}
function findAccount(map, ref) {
	if (ref && typeof ref === "object") ref = ref.code !== undefined ? String(ref.code) : Number(ref.id);
	if (typeof ref === "number") return map.byId.get(ref) || null;
	return map.byCode.get(String(ref == null ? "" : ref).trim()) || null;
}

/** Виміри рядка { <код типу> | <slot>: id } → [d1..d5] за слотами рахунку */
function dimSlots(acc, given, side, lineNo) {
	const out = [null, null, null, null, null];
	const g = given && typeof given === "object" ? given : {};
	for (const d of acc.dims) {
		let v = g[d.code];
		if (v === undefined) v = g[d.slot];
		if (v === undefined) v = g[String(d.slot)];
		const n = v === null || v === undefined || v === "" ? null : Number(v);
		if (n !== null && !(Number.isInteger(n) && n > 0)) throw httpErr(400, "journal.e.dim_value", { line: lineNo, account: acc.code });
		if (n === null && d.required) throw httpErr(400, "journal.e.dim_required", { line: lineNo, account: acc.code, side });
		out[d.slot - 1] = n;
	}
	return out;
}

/* ═══ Хеш ═══ */
function hashOf(head, lines, prevHash) {
	const canon = JSON.stringify({
		l: Number(head.id_ledger),
		n: head.number,
		d: head.date_op,
		dd: head.date_doc || null,
		s: [head.source_type || null, head.source_id ? String(head.source_id) : null, head.source_ref || null],
		o: head.op_type || null,
		x: head.description || null,
		r: head.reversal_of ? String(head.reversal_of) : null,
		...(head.id_partner_organization ? { g: String(head.id_partner_organization) } : {}),
		e: lines.map((e) => [e.line_no, e.account_dt, e.account_ct, String(e.amount), e.currency || null, e.amount_cur == null ? null : String(e.amount_cur), e.qty == null ? null : String(e.qty), e.dt, e.ct]),
		p: prevHash || null,
	});
	return crypto.createHash("sha256").update(canon).digest("hex");
}

/* ═══ Підготовка рядків ═══ */
async function prepare(q, req, head, lines) {
	const l = await ledgerFor(q, head.id_organization, head.id_ledger);
	if (!Array.isArray(lines) || !lines.length) throw httpErr(400, "journal.e.no_lines");
	if (lines.length > MAX_LINES) throw httpErr(400, "journal.e.too_many_lines", { n: MAX_LINES });
	const map = await chartAccounts(q, l.id_chart);
	const chart = require("./charts");
	const dp = money.decimalsOf(l.currency);
	const out = [];
	for (const [i, x] of lines.entries()) {
		const n = i + 1;
		const dt = findAccount(map, x.dt);
		const ct = findAccount(map, x.ct);
		if (!dt) throw httpErr(400, "journal.e.account", { line: n, code: String(x.dt) });
		if (!ct) throw httpErr(400, "journal.e.account", { line: n, code: String(x.ct) });
		for (const a of [dt, ct]) {
			if (a.group) throw httpErr(400, "journal.e.account_group", { line: n, code: a.code });
			if (!a.active) throw httpErr(400, "journal.e.account_inactive", { line: n, code: a.code });
		}
		if ((dt.type === "off_balance") !== (ct.type === "off_balance")) throw httpErr(400, "journal.e.off_balance_mix", { line: n });
		if (!(await chart.isAllowed(l.id_chart, dt.code, ct.code))) throw httpErr(400, "journal.e.correspondence", { line: n, dt: dt.code, ct: ct.code });
		let amount;
		try {
			amount = money.D(x.amount).round(dp);
		} catch (e) {
			throw httpErr(400, "journal.e.amount", { line: n });
		}
		if (amount.isZero()) throw httpErr(400, "journal.e.amount", { line: n });
		const cur = x.currency ? String(x.currency).toUpperCase() : null;
		let amountCur = null;
		let rate = null;
		if (cur && cur !== l.currency) {
			if (!/^[A-Z]{3}$/.test(cur)) throw httpErr(400, "journal.e.currency", { line: n });
			if (!dt.currency_tracking && !ct.currency_tracking) throw httpErr(400, "journal.e.currency_account", { line: n });
			try {
				amountCur = money.D(x.amount_cur).round(money.decimalsOf(cur));
			} catch (e) {
				throw httpErr(400, "journal.e.amount_cur", { line: n });
			}
			// Нуль у валюті дозволено лише з revaluation: true — курсова різниця (L10) змінює лише суму в валюті книги
			if (amountCur.isZero() ? !x.revaluation : amountCur.sign() !== amount.sign()) throw httpErr(400, "journal.e.amount_cur", { line: n });
			rate = x.rate ? money.D(x.rate) : amountCur.isZero() ? null : amount.div(amountCur, 10).trim();
		}
		let qty = null;
		if (x.qty !== undefined && x.qty !== null && x.qty !== "") {
			if (!dt.quantity_tracking && !ct.quantity_tracking) throw httpErr(400, "journal.e.qty_account", { line: n });
			try {
				qty = money.D(x.qty).round(4);
			} catch (e) {
				throw httpErr(400, "journal.e.qty", { line: n });
			}
		}
		out.push({
			line_no: n,
			account_dt: dt.id,
			account_ct: ct.id,
			dt_code: dt.code,
			ct_code: ct.code,
			amount: amount.toFixed(dp),
			currency: cur && cur !== l.currency ? cur : null,
			amount_cur: amountCur ? amountCur.toFixed(money.decimalsOf(cur)) : null,
			rate: rate ? rate.toString() : null,
			qty: qty ? qty.toFixed(4) : null,
			dt: dimSlots(dt, x.dt_dims, "dt", n),
			ct: dimSlots(ct, x.ct_dims, "ct", n),
			comment: String(x.comment || "").trim().slice(0, 500) || null,
		});
	}
	return { ledger: l, lines: out, dp };
}

/* ═══ Підсумки ═══ */
async function applyBalances(conn, idLedger, dateOp, lines, sign = 1) {
	const period = dateOp.slice(0, 8) + "01";
	for (const e of lines) {
		for (const side of ["dt", "ct"]) {
			const acc = side === "dt" ? e.account_dt : e.account_ct;
			const d = e[side].map((v) => v || 0);
			const amt = money.D(e.amount).times(sign).toString();
			const cur = e.amount_cur ? money.D(e.amount_cur).times(sign).toString() : "0";
			const qty = e.qty ? money.D(e.qty).times(sign).toString() : "0";
			const isDt = side === "dt";
			await conn.query(
				`INSERT INTO ${T.b} (id_ledger, id_account, period, currency, d1, d2, d3, d4, d5, dt_amount, ct_amount, dt_cur, ct_cur, dt_qty, ct_qty)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON DUPLICATE KEY UPDATE dt_amount = dt_amount + VALUES(dt_amount), ct_amount = ct_amount + VALUES(ct_amount), dt_cur = dt_cur + VALUES(dt_cur),
				   ct_cur = ct_cur + VALUES(ct_cur), dt_qty = dt_qty + VALUES(dt_qty), ct_qty = ct_qty + VALUES(ct_qty)`,
				[idLedger, acc, period, e.currency || "", ...d, isDt ? amt : 0, isDt ? 0 : amt, isDt ? cur : 0, isDt ? 0 : cur, isDt ? qty : 0, isDt ? 0 : qty]
			);
		}
	}
}

/* ═══ Запис проведеної операції ═══ */
async function writePosted(conn, req, head, prep, extra = {}) {
	const l = prep.ledger;
	head = { ...head, description: head.description ? String(head.description).slice(0, 1000) : null, source_ref: head.source_ref ? String(head.source_ref).slice(0, 128) : null };
	// Серіалізація ланцюжка книги
	await conn.query(`SELECT id FROM ${T.led} WHERE id = ? FOR UPDATE`, [l.id]);
	const per = await require("./periods").assertOpen(req, l.id_organization, head.date_op);
	const n = await require("./numbering").next(conn, "journal", { id_organization: l.id_organization, date: head.date_op });
	const [[prev]] = await conn.query(`SELECT hash FROM ${T.j} WHERE id_ledger = ? AND hash IS NOT NULL ORDER BY id DESC LIMIT 1`, [l.id]);
	const prevHash = prev ? prev.hash : null;
	const h = { ...head, id_ledger: l.id, number: n.number };
	const hash = hashOf(h, prep.lines, prevHash);
	let total = money.D(0);
	prep.lines.forEach((e) => (total = total.plus(e.amount)));
	const row = {
		id_organization: l.id_organization,
		id_ledger: l.id,
		number: n.number,
		date_op: head.date_op,
		date_doc: head.date_doc || null,
		id_period: per.id_period,
		source_type: head.source_type || null,
		source_id: head.source_id || null,
		source_ref: head.source_ref || null,
		op_type: head.op_type || null,
		description: head.description || null,
		status: "posted",
		reversal_of: head.reversal_of || null,
		rule_refs: head.rule_refs ? String(head.rule_refs).slice(0, 255) : null,
		fingerprint: head.fingerprint || null,
		id_partner_organization: Number(head.id_partner_organization) || null,
		total: total.toFixed(prep.dp),
		created_by: extra.created_by || me(req),
		approved_by: extra.approved_by || null,
		prev_hash: prevHash,
		hash,
	};
	let id = extra.id;
	if (id) await conn.query(`UPDATE ${T.j} SET ?, draft_lines = NULL, date_posted = NOW() WHERE id = ?`, [row, id]);
	else {
		const [r] = await conn.query(`INSERT INTO ${T.j} SET ?, date_add = NOW(), date_posted = NOW()`, [row]);
		id = r.insertId;
	}
	for (const e of prep.lines)
		await conn.query(
			`INSERT INTO ${T.e} (id_journal, id_ledger, id_organization, line_no, date_op, account_dt, account_ct, amount, currency, amount_cur, rate, qty,
			   dt1, dt2, dt3, dt4, dt5, ct1, ct2, ct3, ct4, ct5, comment) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[id, l.id, l.id_organization, e.line_no, head.date_op, e.account_dt, e.account_ct, e.amount, e.currency, e.amount_cur, e.rate, e.qty, ...e.dt, ...e.ct, e.comment]
		);
	await applyBalances(conn, l.id, head.date_op, prep.lines, 1);
	return { id: Number(id), number: n.number };
}

/** Провести операцію з модуля (ідемпотентно за source_ref у книзі) */
async function post(req, head, opts = {}) {
	await ready();
	if (!isDate(head.date_op)) throw httpErr(400, "journal.e.date");
	if (head.date_doc && !isDate(head.date_doc)) throw httpErr(400, "journal.e.date");
	assertOrg(req, head.id_organization);
	const own = !opts.conn;
	const conn = opts.conn || (await pool.getConnection());
	try {
		if (own) await conn.beginTransaction();
		const prep = await prepare(conn, req, head, head.lines);
		if (head.source_ref) {
			await conn.query(`SELECT id FROM ${T.led} WHERE id = ? FOR UPDATE`, [prep.ledger.id]);
			const [[ex]] = await conn.query(`SELECT id, number FROM ${T.j} WHERE id_ledger = ? AND source_ref = ? AND status = 'posted' LIMIT 1`, [prep.ledger.id, head.source_ref]);
			if (ex) {
				if (own) await conn.commit();
				return { id: Number(ex.id), number: ex.number, existed: true };
			}
		}
		const r = await writePosted(conn, req, head, prep);
		if (own) await conn.commit();
		return r;
	} catch (e) {
		if (own) await conn.rollback().catch(() => {});
		throw e;
	} finally {
		if (own) conn.release();
	}
}

/** Сторно: нова операція з тими самими рахунками й протилежним знаком на дату date */
async function reverse(req, id, { date, description, conn: outer } = {}) {
	await ready();
	const own = !outer;
	const conn = outer || (await pool.getConnection());
	try {
		if (own) await conn.beginTransaction();
		const [[j]] = await conn.query(`SELECT * FROM ${T.j} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!j) throw httpErr(404, "journal.e.not_found");
		assertOrg(req, j.id_organization);
		if (j.status !== "posted") throw httpErr(400, "journal.e.not_posted");
		if (j.reversal_of) throw httpErr(400, "journal.e.reverse_reversal");
		const d = isDate(date) ? date : ymd(j.date_op);
		if (d < ymd(j.date_op)) throw httpErr(400, "journal.e.reverse_date");
		const [rows] = await conn.query(`SELECT * FROM ${T.e} WHERE id_journal = ? ORDER BY line_no`, [j.id]);
		const l = await ledgerFor(conn, j.id_organization, j.id_ledger);
		const dp = money.decimalsOf(l.currency);
		const lines = rows.map((e) => ({
			line_no: e.line_no,
			account_dt: Number(e.account_dt),
			account_ct: Number(e.account_ct),
			amount: money.D(e.amount).neg().toFixed(dp),
			currency: e.currency || null,
			amount_cur: e.amount_cur == null ? null : money.D(e.amount_cur).neg().toFixed(money.decimalsOf(e.currency)),
			rate: e.rate == null ? null : String(e.rate),
			qty: e.qty == null ? null : money.D(e.qty).neg().toFixed(4),
			dt: [e.dt1, e.dt2, e.dt3, e.dt4, e.dt5].map((v) => (v ? Number(v) : null)),
			ct: [e.ct1, e.ct2, e.ct3, e.ct4, e.ct5].map((v) => (v ? Number(v) : null)),
			comment: e.comment,
		}));
		const head = {
			id_organization: j.id_organization,
			id_ledger: j.id_ledger,
			date_op: d,
			date_doc: d,
			source_type: j.source_type,
			source_id: j.source_id,
			source_ref: null,
			op_type: j.op_type,
			description: description || `${j.number}${j.description ? " · " + j.description : ""}`,
			reversal_of: j.id,
			id_partner_organization: j.id_partner_organization || null,
		};
		const r = await writePosted(conn, req, head, { ledger: l, lines, dp });
		await conn.query(`UPDATE ${T.j} SET status = 'reversed', reversed_by = ? WHERE id = ?`, [r.id, j.id]);
		if (own) await conn.commit();
		// Сторно людиною; сторно обробника документів фіксує posting.processDoc
		if (own && me(req)) await require("./impact").note(Number(j.id_organization), d, j.source_type || "manual", Number(j.source_id) || Number(j.id)).catch(() => {});
		return r;
	} catch (e) {
		if (own) await conn.rollback().catch(() => {});
		throw e;
	} finally {
		if (own) conn.release();
	}
}
async function reverseBySource(req, { id_organization, id_ledger, source_ref, date, conn }) {
	const q = conn || pool;
	const l = await ledgerFor(q, id_organization, id_ledger);
	const [[j]] = await q.query(`SELECT id FROM ${T.j} WHERE id_ledger = ? AND source_ref = ? AND status = 'posted' LIMIT 1`, [l.id, source_ref]);
	return j ? reverse(req, j.id, { date, conn }) : null;
}

/* ═══ Ручні операції ═══ */
async function saveDraft(req, id, b) {
	await ready();
	assertOrg(req, b.id_organization);
	if (!isDate(b.date_op)) throw httpErr(400, "journal.e.date");
	// Перевірка рядків уже на етапі чернетки
	const prep = await prepare(pool, req, b, b.lines);
	const row = {
		id_organization: Number(b.id_organization),
		id_ledger: prep.ledger.id,
		date_op: b.date_op,
		date_doc: isDate(b.date_doc) ? b.date_doc : null,
		op_type: "manual",
		source_type: "manual",
		description: String(b.description || "").trim().slice(0, 1000) || null,
		draft_lines: JSON.stringify(b.lines.map((x) => ({ dt: x.dt, ct: x.ct, amount: String(x.amount), currency: x.currency || null, amount_cur: x.amount_cur == null ? null : String(x.amount_cur), qty: x.qty == null || x.qty === "" ? null : String(x.qty), dt_dims: x.dt_dims || {}, ct_dims: x.ct_dims || {}, comment: x.comment || null }))),
	};
	let total = money.D(0);
	prep.lines.forEach((e) => (total = total.plus(e.amount)));
	row.total = total.toFixed(prep.dp);
	if (id) {
		const [[j]] = await pool.query(`SELECT * FROM ${T.j} WHERE id = ?`, [Number(id)]);
		if (!j) throw httpErr(404, "journal.e.not_found");
		assertOrg(req, j.id_organization);
		if (!["draft", "pending"].includes(j.status)) throw httpErr(400, "journal.e.not_draft");
		await approvals().assertEditable("journal_entry", j.id);
		await pool.query(`UPDATE ${T.j} SET ?, status = 'draft', approved_by = NULL WHERE id = ?`, [row, j.id]);
		return { id: Number(j.id) };
	}
	const [r] = await pool.query(`INSERT INTO ${T.j} SET ?, status = 'draft', created_by = ?, date_add = NOW()`, [row, me(req)]);
	return { id: Number(r.insertId) };
}
const approvals = () => require("../approvals/approvals");
async function loadDraft(q, id, lock) {
	const [[j]] = await q.query(`SELECT * FROM ${T.j} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id)]);
	if (!j) throw httpErr(404, "journal.e.not_found");
	if (!["draft", "pending"].includes(j.status)) throw httpErr(400, "journal.e.not_draft");
	let lines = j.draft_lines;
	if (typeof lines === "string") lines = JSON.parse(lines);
	return { j, lines: lines || [] };
}
/** Подати чернетку: з погодженням — на погодження, без — провести одразу */
async function submit(req, id) {
	// Маршрут погодження (Налаштування → Маршрути погодження) замінює просте погодження: рішення приймають погоджувачі маршруту
	if (await approvals().needs("journal_entry", id)) {
		const { j } = await loadDraft(pool, id);
		assertOrg(req, j.id_organization);
		await approvals().submit(req, "journal_entry", id);
		await pool.query(`UPDATE ${T.j} SET status = 'pending' WHERE id = ? AND status = 'draft'`, [j.id]);
		return { status: "pending" };
	}
	const s = await getSettings();
	if (!s.manual_approval) return approve(req, id, true);
	const { j } = await loadDraft(pool, id);
	assertOrg(req, j.id_organization);
	await pool.query(`UPDATE ${T.j} SET status = 'pending' WHERE id = ? AND status = 'draft'`, [j.id]);
	// Сповіщення групам, що мають право погоджувати
	try {
		const [groups] = await pool.query(
			`SELECT gp.id_group FROM \`${P}users_groups_permissions\` gp JOIN \`${P}users_permissions_pages\` pg ON pg.id = gp.id_page WHERE pg.slug = ? AND gp.can_edit = 1`,
			[PAGE]
		);
		const title = require("../../config/i18n/i18n").__({ phrase: "journal.n.pending", locale: process.env.APP_LOCALE || "uk" });
		for (const g of groups)
			Promise.resolve(
				require("../notifications").notify({
					type: "accounting",
					channels: ["inapp"],
					audience: { group: Number(g.id_group) },
					key: `journal_pending_${j.id}_${g.id_group}`,
					priority: 4,
					payload: { title, message: j.description || "", url: `/finance/journal/?id=${j.id}`, date: new Date().toISOString() },
				})
			).catch(() => {});
	} catch (e) {}
	return { status: "pending" };
}
async function approve(req, id, direct = false) {
	await ready();
	await approvals().guard("journal_entry", id);
	const s = await getSettings();
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const { j, lines } = await loadDraft(conn, id, true);
		assertOrg(req, j.id_organization);
		if (!direct && j.status !== "pending" && s.manual_approval) throw httpErr(400, "journal.e.not_pending");
		if (s.manual_approval && s.four_eyes && Number(j.created_by) === me(req)) throw httpErr(403, "journal.e.four_eyes");
		const head = { id_organization: j.id_organization, id_ledger: j.id_ledger, date_op: ymd(j.date_op), date_doc: ymd(j.date_doc), source_type: "manual", source_id: j.id, source_ref: `manual:${j.id}`, op_type: "manual", description: j.description };
		const prep = await prepare(conn, req, head, lines);
		const r = await writePosted(conn, req, head, prep, { id: j.id, created_by: j.created_by, approved_by: s.manual_approval ? me(req) : null });
		await conn.commit();
		await require("./impact").note(Number(j.id_organization), head.date_op, "manual", Number(j.id)).catch(() => {});
		return { ...r, status: "posted" };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}
async function reject(req, id) {
	await approvals().assertEditable("journal_entry", id);
	const { j } = await loadDraft(pool, id);
	assertOrg(req, j.id_organization);
	await pool.query(`UPDATE ${T.j} SET status = 'draft' WHERE id = ?`, [j.id]);
	return { status: "draft" };
}
async function removeDraft(req, id) {
	await approvals().assertEditable("journal_entry", id);
	const { j } = await loadDraft(pool, id);
	assertOrg(req, j.id_organization);
	await pool.query(`DELETE FROM ${T.j} WHERE id = ? AND status IN ('draft', 'pending')`, [j.id]);
	return {};
}

/* ═══ Типові операції ═══ */
const PARAM_RE = /^[a-z][a-z0-9_]{0,31}$/;
const json = (v, d) => (v == null ? d : typeof v === "string" ? JSON.parse(v) : v);
const templateRow = (r) => ({ id: Number(r.id), id_chart: Number(r.id_chart), id_organization: r.id_organization ? Number(r.id_organization) : null, name: r.name, description: r.description || "", params: json(r.params, []), lines: json(r.lines, []), active: !!r.active });
async function ledgerById(req, id) {
	const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id = ?`, [Number(id) || 0]);
	if (!l) throw httpErr(400, "journal.e.no_ledger");
	assertOrg(req, l.id_organization);
	if (!l.id_chart) throw httpErr(400, "journal.e.no_chart");
	return l;
}
/** Шаблони книги: спільні для плану рахунків і власні шаблони організації */
async function templates(req, idLedger) {
	await ready();
	const l = await ledgerById(req, idLedger);
	const [rows] = await pool.query(`SELECT * FROM ${T.tpl} WHERE id_chart = ? AND (id_organization IS NULL OR id_organization = ?) ORDER BY active DESC, name`, [l.id_chart, l.id_organization]);
	return { rows: rows.map(templateRow) };
}
async function templateFor(req, l, id) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.tpl} WHERE id = ? AND id_chart = ? AND (id_organization IS NULL OR id_organization = ?)`, [Number(id) || 0, l.id_chart, l.id_organization]);
	if (!r) throw httpErr(404, "journal.e.template");
	return r;
}
/** Перевірити параметри й рядки шаблону: рахунки є в плані, формули компілюються */
async function checkTemplate(l, b) {
	const formula = require("../../helpers/formula");
	const seen = new Set();
	const params = (Array.isArray(b.params) ? b.params : []).slice(0, 20).map((p) => {
		const code = String(p.code || "").trim().toLowerCase();
		if (!PARAM_RE.test(code) || seen.has(code)) throw httpErr(400, "journal.e.template_param", { code });
		seen.add(code);
		const value = String(p.value == null ? "" : p.value).replace(/\s/g, "").replace(",", ".");
		if (value && !money.isNumeric(value)) throw httpErr(400, "journal.e.template_param", { code });
		return { code, label: String(p.label || "").trim().slice(0, 128) || code, value };
	});
	const src = Array.isArray(b.lines) ? b.lines : [];
	if (!src.length) throw httpErr(400, "journal.e.no_lines");
	if (src.length > 200) throw httpErr(400, "journal.e.too_many_lines", { n: 200 });
	const map = await chartAccounts(pool, l.id_chart);
	const lines = src.map((x, i) => {
		const n = i + 1;
		for (const side of ["dt", "ct"]) {
			const a = findAccount(map, String(x[side] || ""));
			if (!a) throw httpErr(400, "journal.e.account", { line: n, code: String(x[side] || "") });
			if (a.group) throw httpErr(400, "journal.e.account_group", { line: n, code: a.code });
		}
		const out = { dt: String(x.dt).trim(), ct: String(x.ct).trim(), dt_dims: x.dt_dims || {}, ct_dims: x.ct_dims || {}, currency: x.currency ? String(x.currency).toUpperCase() : null, comment: String(x.comment || "").trim().slice(0, 500) || null };
		for (const f of ["amount", "amount_cur", "qty"]) {
			const v = String(x[f] == null ? "" : x[f]).trim();
			if (!v) {
				if (f === "amount") throw httpErr(400, "journal.e.amount", { line: n });
				continue;
			}
			try {
				formula.compile(v);
			} catch (e) {
				throw httpErr(400, "journal.e.template_formula", { line: n, message: e.message });
			}
			out[f] = v;
		}
		return out;
	});
	return { params, lines };
}
async function saveTemplate(req, b) {
	await ready();
	const l = await ledgerById(req, b.id_ledger);
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "journal.e.template_name");
	const { params, lines } = await checkTemplate(l, b);
	const row = { id_chart: l.id_chart, id_organization: b.shared ? null : l.id_organization, name, description: String(b.description || "").trim().slice(0, 1000) || null, params: JSON.stringify(params), lines: JSON.stringify(lines), active: b.active === false ? 0 : 1, id_user: me(req) };
	if (b.id) {
		const cur = await templateFor(req, l, b.id);
		await pool.query(`UPDATE ${T.tpl} SET ?, date_edit = NOW() WHERE id = ?`, [row, cur.id]);
		return { id: Number(cur.id) };
	}
	const [r] = await pool.query(`INSERT INTO ${T.tpl} SET ?, date_add = NOW(), date_edit = NOW()`, [row]);
	return { id: Number(r.insertId) };
}
async function removeTemplate(req, idLedger, id) {
	const l = await ledgerById(req, idLedger);
	const r = await templateFor(req, l, id);
	await pool.query(`DELETE FROM ${T.tpl} WHERE id = ?`, [r.id]);
	return {};
}
/** Рядки операції за шаблоном: значення параметрів → суми; рядок з нульовою сумою пропускається */
async function applyTemplate(req, f) {
	await ready();
	const l = await ledgerById(req, f.id_ledger);
	if (!isDate(f.date)) throw httpErr(400, "journal.e.date");
	const t = templateRow(await templateFor(req, l, f.id));
	const vars = {};
	for (const p of t.params) {
		const v = String((f.values && f.values[p.code]) ?? p.value ?? "").replace(/\s/g, "").replace(",", ".") || "0";
		if (!money.isNumeric(v)) throw httpErr(400, "journal.e.template_param", { code: p.label });
		vars[p.code] = v;
	}
	const formula = require("../../helpers/formula");
	const nParams = require("./params");
	const ctx = { date: f.date, id_organization: l.id_organization };
	const dp = money.decimalsOf(l.currency);
	const calc = async (src, n) => {
		try {
			return money.D(formula.toJson(await nParams.evaluate(src, vars, ctx)));
		} catch (e) {
			throw httpErr(400, "journal.e.template_formula", { line: n, message: e.message });
		}
	};
	const lines = [];
	for (const [i, x] of t.lines.entries()) {
		const amount = (await calc(x.amount, i + 1)).round(dp);
		if (amount.isZero()) continue;
		lines.push({
			dt: x.dt, ct: x.ct, amount: amount.toFixed(dp), dt_dims: x.dt_dims || {}, ct_dims: x.ct_dims || {}, comment: x.comment, currency: x.currency || null,
			amount_cur: x.amount_cur ? (await calc(x.amount_cur, i + 1)).round(2).toString() : null,
			qty: x.qty ? (await calc(x.qty, i + 1)).round(4).toString() : null,
		});
	}
	if (!lines.length) throw httpErr(400, "journal.e.template_zero");
	return { description: t.description || t.name, lines };
}

/* ═══ Перегляд ═══ */
async function list(req, f = {}) {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	const a = allowedOf(req);
	if (a) {
		if (!a.length) return { rows: [], total: 0 };
		where.push("j.id_organization IN (?)");
		params.push(a);
	}
	if (Number(f.id_organization)) (where.push("j.id_organization = ?"), params.push(Number(f.id_organization)));
	if (Number(f.id_ledger)) (where.push("j.id_ledger = ?"), params.push(Number(f.id_ledger)));
	if (isDate(f.from)) (where.push("(j.date_op >= ? OR j.status IN ('draft', 'pending'))"), params.push(f.from));
	if (isDate(f.to)) (where.push("(j.date_op <= ? OR j.status IN ('draft', 'pending'))"), params.push(f.to));
	if (["draft", "pending", "posted", "reversed"].includes(f.status)) (where.push("j.status = ?"), params.push(f.status));
	if (f.source_type) (where.push("j.source_type = ?"), params.push(String(f.source_type)));
	if (f.q) {
		const q = `%${String(f.q).replace(/[%_\\]/g, "\\$&")}%`;
		where.push("(j.number LIKE ? OR j.description LIKE ? OR j.source_ref LIKE ?)");
		params.push(q, q, q);
	}
	if (f.account) {
		where.push(`EXISTS (SELECT 1 FROM ${T.e} e JOIN ${T.acc} x ON x.id IN (e.account_dt, e.account_ct) WHERE e.id_journal = j.id AND x.code LIKE ?)`);
		params.push(String(f.account).replace(/[%_\\]/g, "\\$&") + "%");
	}
	const limit = Math.min(200, Math.max(1, parseInt(f.limit, 10) || 50));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.j} j WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(
		`SELECT j.id, j.id_organization, o.name_short AS organization, j.id_ledger, l.name AS ledger, l.currency, j.number, j.date_op, j.date_doc, j.source_type, j.source_id, j.source_ref,
		        j.op_type, j.description, j.status, j.total, j.reversal_of, j.reversed_by, j.created_by, j.approved_by,
		        NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS author
		   FROM ${T.j} j JOIN ${T.led} l ON l.id = j.id_ledger JOIN ${T.org} o ON o.id = j.id_organization
		   LEFT JOIN \`${P}users\` u ON u.id = j.created_by
		  WHERE ${where.join(" AND ")} ORDER BY FIELD(j.status, 'pending', 'draft') DESC, j.date_op DESC, j.id DESC LIMIT ? OFFSET ?`,
		[...params, limit, (page - 1) * limit]
	);
	return {
		total: Number(cnt.n),
		page,
		limit,
		rows: rows.map((r) => ({ ...r, id: Number(r.id), date_op: ymd(r.date_op), date_doc: ymd(r.date_doc), source_id: r.source_id ? String(r.source_id) : null, reversal_of: r.reversal_of ? Number(r.reversal_of) : null, reversed_by: r.reversed_by ? Number(r.reversed_by) : null })),
	};
}

async function get(req, id, lang = "en") {
	await ready();
	const [[j]] = await pool.query(
		`SELECT j.*, l.name AS ledger, l.currency AS ledger_currency, l.id_chart, o.name_short AS organization,
		        NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS author, NULLIF(TRIM(CONCAT_WS(' ', v.first_name, v.last_name)), '') AS approver,
		        r.number AS reversal_number, rb.number AS reversed_number, gp.name_short AS partner_organization
		   FROM ${T.j} j JOIN ${T.led} l ON l.id = j.id_ledger JOIN ${T.org} o ON o.id = j.id_organization LEFT JOIN ${T.org} gp ON gp.id = j.id_partner_organization
		   LEFT JOIN \`${P}users\` u ON u.id = j.created_by LEFT JOIN \`${P}users\` v ON v.id = j.approved_by
		   LEFT JOIN ${T.j} r ON r.id = j.reversal_of LEFT JOIN ${T.j} rb ON rb.id = j.reversed_by
		  WHERE j.id = ?`,
		[Number(id)]
	);
	if (!j) throw httpErr(404, "journal.e.not_found");
	assertOrg(req, j.id_organization);
	const map = await chartAccounts(pool, j.id_chart);
	const nameOf = (a) => {
		let n = a.names;
		if (typeof n === "string")
			try {
				n = JSON.parse(n);
			} catch (e) {
				n = null;
			}
		return (n && (n[lang] || n.en)) || a.name;
	};
	const chart = require("./charts");
	let lines;
	if (["draft", "pending"].includes(j.status)) {
		let dl = j.draft_lines;
		if (typeof dl === "string") dl = JSON.parse(dl);
		lines = (dl || []).map((x, i) => {
			const dt = findAccount(map, x.dt);
			const ct = findAccount(map, x.ct);
			return { line_no: i + 1, ...x, dt_code: dt ? dt.code : String(x.dt), ct_code: ct ? ct.code : String(x.ct), dt_name: dt ? nameOf(dt) : "", ct_name: ct ? nameOf(ct) : "", dt_dims_list: [], ct_dims_list: [] };
		});
	} else {
		const [rows] = await pool.query(`SELECT * FROM ${T.e} WHERE id_journal = ? ORDER BY line_no`, [j.id]);
		lines = rows.map((e) => {
			const dt = map.byId.get(Number(e.account_dt));
			const ct = map.byId.get(Number(e.account_ct));
			return {
				line_no: e.line_no,
				dt_code: dt ? dt.code : "?",
				ct_code: ct ? ct.code : "?",
				dt_name: dt ? nameOf(dt) : "",
				ct_name: ct ? nameOf(ct) : "",
				amount: String(e.amount),
				currency: e.currency,
				amount_cur: e.amount_cur == null ? null : String(e.amount_cur),
				rate: e.rate == null ? null : String(e.rate),
				qty: e.qty == null ? null : String(e.qty),
				comment: e.comment,
				_dt: dt,
				_ct: ct,
				_dtv: [e.dt1, e.dt2, e.dt3, e.dt4, e.dt5],
				_ctv: [e.ct1, e.ct2, e.ct3, e.ct4, e.ct5],
			};
		});
	}
	// Назви значень вимірів (пакетно за типом)
	const want = new Map();
	const collect = (acc, vals, dims) => {
		for (const d of acc ? acc.dims : []) {
			const v = vals ? vals[d.slot - 1] : dims ? dims[d.code] || dims[d.slot] : null;
			if (!v) continue;
			if (!want.has(d.code)) want.set(d.code, new Set());
			want.get(d.code).add(Number(v));
		}
	};
	for (const ln of lines) {
		if (ln._dt !== undefined) (collect(ln._dt, ln._dtv), collect(ln._ct, ln._ctv));
		else (collect(findAccount(map, ln.dt), null, ln.dt_dims), collect(findAccount(map, ln.ct), null, ln.ct_dims));
	}
	const names = new Map();
	for (const [code, ids] of want) names.set(code, await chart.resolve(code, [...ids], lang));
	const dimList = (acc, vals, dims) =>
		(acc ? acc.dims : [])
			.map((d) => {
				const v = vals ? vals[d.slot - 1] : dims ? dims[d.code] || dims[d.slot] : null;
				return v ? { code: d.code, slot: d.slot, id: Number(v), name: (names.get(d.code) && names.get(d.code).get(Number(v))) || `#${v}` } : null;
			})
			.filter(Boolean);
	for (const ln of lines) {
		if (ln._dt !== undefined) {
			ln.dt_dims_list = dimList(ln._dt, ln._dtv);
			ln.ct_dims_list = dimList(ln._ct, ln._ctv);
			delete ln._dt, delete ln._ct, delete ln._dtv, delete ln._ctv;
		} else {
			ln.dt_dims_list = dimList(findAccount(map, ln.dt), null, ln.dt_dims);
			ln.ct_dims_list = dimList(findAccount(map, ln.ct), null, ln.ct_dims);
		}
	}
	return {
		journal: {
			id: Number(j.id),
			id_organization: Number(j.id_organization),
			organization: j.organization,
			id_ledger: Number(j.id_ledger),
			ledger: j.ledger,
			currency: j.ledger_currency,
			number: j.number,
			date_op: ymd(j.date_op),
			date_doc: ymd(j.date_doc),
			source_type: j.source_type,
			source_id: j.source_id ? String(j.source_id) : null,
			source_ref: j.source_ref,
			op_type: j.op_type,
			description: j.description,
			status: j.status,
			total: String(j.total),
			reversal_of: j.reversal_of ? Number(j.reversal_of) : null,
			reversal_number: j.reversal_number || null,
			reversed_by: j.reversed_by ? Number(j.reversed_by) : null,
			reversed_number: j.reversed_number || null,
			id_partner_organization: j.id_partner_organization ? Number(j.id_partner_organization) : null,
			partner_organization: j.partner_organization || null,
			author: j.author,
			approver: j.approver,
			created_by: j.created_by ? Number(j.created_by) : null,
			date_add: j.date_add,
			date_posted: j.date_posted,
			hash: j.hash,
		},
		lines,
	};
}

/** Рахунки книги для вибору в ручній операції: робочі (не групові, діють) з вимірами */
async function ledgerAccounts(req, idLedger, lang = "en") {
	const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id = ?`, [Number(idLedger)]);
	if (!l) throw httpErr(404, "journal.e.not_found");
	assertOrg(req, l.id_organization);
	if (!l.id_chart) throw httpErr(400, "journal.e.no_chart");
	const map = await chartAccounts(pool, l.id_chart);
	const i18nName = (d) => (d.is_system ? null : d.name);
	return {
		currency: l.currency,
		rows: [...map.byId.values()]
			.filter((a) => a.active && !a.group)
			.sort((x, y) => String(x.code).localeCompare(String(y.code), undefined, { numeric: true }))
			.map((a) => {
				let n = a.names;
				if (typeof n === "string")
					try {
						n = JSON.parse(n);
					} catch (e) {
						n = null;
					}
				return {
					id: a.id,
					code: a.code,
					name: (n && (n[lang] || n.en)) || a.name,
					type: a.type,
					currency: !!a.currency_tracking,
					quantity: !!a.quantity_tracking,
					dims: a.dims.map((d) => ({ slot: d.slot, code: d.code, kind: d.kind, required: d.required, is_system: d.is_system, name: i18nName(d) })),
				};
			}),
	};
}

/* ═══ Перевірка цілісності ═══ */
/** Перерахувати ланцюжок хешів книги; повертає перший розрив або ok */
async function verify(req, idLedger) {
	const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id = ?`, [Number(idLedger)]);
	if (!l) throw httpErr(404, "journal.e.not_found");
	assertOrg(req, l.id_organization);
	let prev = null;
	let checked = 0;
	let lastId = 0;
	for (;;) {
		const [js] = await pool.query(`SELECT * FROM ${T.j} WHERE id_ledger = ? AND hash IS NOT NULL AND id > ? ORDER BY id LIMIT 500`, [l.id, lastId]);
		if (!js.length) break;
		const [es] = await pool.query(`SELECT * FROM ${T.e} WHERE id_journal IN (?) ORDER BY id_journal, line_no`, [js.map((j) => j.id)]);
		const byJ = new Map();
		es.forEach((e) => {
			if (!byJ.has(Number(e.id_journal))) byJ.set(Number(e.id_journal), []);
			byJ.get(Number(e.id_journal)).push(e);
		});
		for (const j of js) {
			const dp = money.decimalsOf(l.currency);
			const lines = (byJ.get(Number(j.id)) || []).map((e) => ({
				line_no: e.line_no,
				account_dt: Number(e.account_dt),
				account_ct: Number(e.account_ct),
				amount: money.D(e.amount).toFixed(dp),
				currency: e.currency || null,
				amount_cur: e.amount_cur == null ? null : money.D(e.amount_cur).toFixed(money.decimalsOf(e.currency)),
				qty: e.qty == null ? null : money.D(e.qty).toFixed(4),
				dt: [e.dt1, e.dt2, e.dt3, e.dt4, e.dt5].map((v) => (v ? Number(v) : null)),
				ct: [e.ct1, e.ct2, e.ct3, e.ct4, e.ct5].map((v) => (v ? Number(v) : null)),
			}));
			const h = hashOf({ ...j, date_op: ymd(j.date_op), date_doc: ymd(j.date_doc) }, lines, prev);
			if ((j.prev_hash || null) !== prev || h !== j.hash) return { ok: false, checked, broken: { id: Number(j.id), number: j.number } };
			prev = j.hash;
			checked++;
			lastId = Number(j.id);
		}
	}
	return { ok: true, checked };
}

/** Перебудувати підсумки книги з проводок (після відновлення бази тощо) */
async function rebuildBalances(req, idLedger) {
	const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id = ?`, [Number(idLedger)]);
	if (!l) throw httpErr(404, "journal.e.not_found");
	assertOrg(req, l.id_organization);
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(`DELETE FROM ${T.b} WHERE id_ledger = ?`, [l.id]);
		for (const side of ["dt", "ct"]) {
			const acc = side === "dt" ? "account_dt" : "account_ct";
			const isDt = side === "dt";
			await conn.query(
				`INSERT INTO ${T.b} (id_ledger, id_account, period, currency, d1, d2, d3, d4, d5, dt_amount, ct_amount, dt_cur, ct_cur, dt_qty, ct_qty)
				 SELECT e.id_ledger, e.${acc}, DATE_FORMAT(e.date_op, '%Y-%m-01'), COALESCE(e.currency, ''),
				        COALESCE(e.${side}1, 0), COALESCE(e.${side}2, 0), COALESCE(e.${side}3, 0), COALESCE(e.${side}4, 0), COALESCE(e.${side}5, 0),
				        ${isDt ? "SUM(e.amount)" : "0"}, ${isDt ? "0" : "SUM(e.amount)"}, ${isDt ? "COALESCE(SUM(e.amount_cur), 0)" : "0"}, ${isDt ? "0" : "COALESCE(SUM(e.amount_cur), 0)"},
				        ${isDt ? "COALESCE(SUM(e.qty), 0)" : "0"}, ${isDt ? "0" : "COALESCE(SUM(e.qty), 0)"}
				   FROM ${T.e} e WHERE e.id_ledger = ?
				  GROUP BY e.id_ledger, e.${acc}, DATE_FORMAT(e.date_op, '%Y-%m-01'), COALESCE(e.currency, ''), COALESCE(e.${side}1, 0), COALESCE(e.${side}2, 0), COALESCE(e.${side}3, 0), COALESCE(e.${side}4, 0), COALESCE(e.${side}5, 0)
				 ON DUPLICATE KEY UPDATE dt_amount = dt_amount + VALUES(dt_amount), ct_amount = ct_amount + VALUES(ct_amount), dt_cur = dt_cur + VALUES(dt_cur), ct_cur = ct_cur + VALUES(ct_cur), dt_qty = dt_qty + VALUES(dt_qty), ct_qty = ct_qty + VALUES(ct_qty)`,
				[l.id]
			);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { ok: true };
}

/**
 * Залишок рахунку (і підрахунків) на дату включно: { dt, ct, balance, cur, qty } з підсумків + проводки поточного місяця.
 * f: { id_ledger, account (код), date, dims: { slot: id } }
 */
async function balance(req, f) {
	const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id = ?`, [Number(f.id_ledger)]);
	if (!l) throw httpErr(404, "journal.e.not_found");
	assertOrg(req, l.id_organization);
	const date = isDate(f.date) ? f.date : new Date().toISOString().slice(0, 10);
	const [accs] = await pool.query(`SELECT id FROM ${T.acc} WHERE id_chart = ? AND (code = ? OR code LIKE ?)`, [l.id_chart, String(f.account), String(f.account).replace(/[%_\\]/g, "\\$&") + "%"]);
	if (!accs.length) return { dt: "0", ct: "0", balance: "0" };
	const ids = accs.map((a) => a.id);
	const dimSql = SLOTS.filter((s) => f.dims && f.dims[s]).map((s) => ` AND d${s} = ${Number(f.dims[s])}`).join("");
	const month = date.slice(0, 8) + "01";
	const [[b]] = await pool.query(`SELECT COALESCE(SUM(dt_amount), 0) AS dt, COALESCE(SUM(ct_amount), 0) AS ct, COALESCE(SUM(dt_qty - ct_qty), 0) AS qty FROM ${T.b} WHERE id_ledger = ? AND id_account IN (?) AND period < ?${dimSql}`, [l.id, ids, month]);
	const sideDims = (side) => SLOTS.filter((s) => f.dims && f.dims[s]).map((s) => ` AND ${side}${s} = ${Number(f.dims[s])}`).join("");
	const [[m1]] = await pool.query(`SELECT COALESCE(SUM(amount), 0) AS s, COALESCE(SUM(qty), 0) AS q FROM ${T.e} WHERE id_ledger = ? AND account_dt IN (?) AND date_op >= ? AND date_op <= ?${sideDims("dt")}`, [l.id, ids, month, date]);
	const [[m2]] = await pool.query(`SELECT COALESCE(SUM(amount), 0) AS s, COALESCE(SUM(qty), 0) AS q FROM ${T.e} WHERE id_ledger = ? AND account_ct IN (?) AND date_op >= ? AND date_op <= ?${sideDims("ct")}`, [l.id, ids, month, date]);
	const dt = money.D(b.dt).plus(m1.s);
	const ct = money.D(b.ct).plus(m2.s);
	return { dt: dt.toString(), ct: ct.toString(), balance: dt.minus(ct).toString(), qty: money.D(b.qty).plus(m1.q).minus(m2.q).toString() };
}

module.exports = {
	ready, getSettings, saveSettings, post, reverse, reverseBySource, saveDraft, submit, approve, reject, removeDraft, templates, saveTemplate, removeTemplate, applyTemplate,
	list, get, ledgerAccounts, verify, rebuildBalances, balance, hashOf,
};
