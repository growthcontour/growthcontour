"use strict";

/**
 * Звіти ядра обліку (етап L7): оборотно-сальдова відомість, картка рахунку, аналіз рахунку (кореспонденції),
 * аналіз за виміром. Рахує з підсумків accounting_balances (повні місяці) і проводок accounting_entries (неповні
 * місяці на краях періоду) — швидко на великих обсягах. Рахунок у звіті включає свої підрахунки.
 *
 * Регістри: журнал реєстрації господарських операцій (registration), головна книга (generalLedger), відомість за одним або
 * двома вимірами за всіма рахунками, де вони є (statement) — у сумі, кількості й валюті. Фільтри за будь-якими вимірами
 * (filters: [{ type, id }]) діють у журналі, картці рахунку і відомості. Набори відомостей за планом рахунків —
 * registerPresets(код плану, [{ code, names, group, accounts, currency }]): ядро дає набір для generic_ifrs, пакети — свої.
 *
 * Право accounting.reports: view.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	b: `\`${P}accounting_balances\``,
	e: `\`${P}accounting_entries\``,
	j: `\`${P}accounting_journal\``,
	acc: `\`${P}accounting_accounts\``,
	ad: `\`${P}accounting_accounts_dimensions\``,
	dt: `\`${P}accounting_dimension_types\``,
	led: `\`${P}accounting_ledgers\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const D = money.D;

/* ═══ Права ═══ */
const PAGE = "accounting.reports";
const PAGE_NAMES = { en: "Accounting reports", uk: "Бухгалтерські звіти", de: "Buchhaltungsberichte", es: "Informes contables", fr: "États comptables", it: "Report contabili", pl: "Raporty księgowe", nl: "Boekhoudrapporten", pt: "Relatórios contábeis", ja: "会計レポート", ko: "회계 보고서", zh: "会计报表" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./journal").ready();
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 6)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 0, 0, 0)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
async function ledgerOf(req, id) {
	const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id = ?`, [Number(id)]);
	if (!l) throw httpErr(404, "areports.e.ledger");
	const a = allowedOf(req);
	if (a && !a.includes(Number(l.id_organization))) throw httpErr(403, "areports.e.forbidden");
	if (!l.id_chart) throw httpErr(400, "areports.e.no_chart");
	return l;
}
/** Скільки рядків віддати: на сторінці 5000, фоновий звіт (controllers/reports) просить більше через max */
const cap = (f) => Math.min(200000, Math.max(1, Number(f.max) || 5000));
function period(f) {
	const t = new Date().toISOString().slice(0, 10);
	const from = isDate(f.from) ? f.from : t.slice(0, 8) + "01";
	const to = isDate(f.to) ? f.to : t;
	if (to < from) throw httpErr(400, "areports.e.dates");
	return { from, to };
}

/* ═══ Дати ═══ */
const utc = (d) => new Date(d + "T00:00:00Z");
const iso = (t) => t.toISOString().slice(0, 10);
const addDays = (d, n) => {
	const t = utc(d);
	t.setUTCDate(t.getUTCDate() + n);
	return iso(t);
};
const monthStart = (d) => d.slice(0, 8) + "01";
const nextMonth = (d) => {
	const t = utc(monthStart(d));
	return iso(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1)));
};
const isMonthEnd = (d) => addDays(d, 1).slice(8) === "01";

/* ═══ Плани рахунків ═══ */
const nameOf = (a, lang) => {
	let n = a.names;
	if (typeof n === "string")
		try {
			n = JSON.parse(n);
		} catch (e) {
			n = null;
		}
	return (n && (n[lang] || n.en)) || a.name;
};
async function accountsOf(idChart) {
	const [rows] = await pool.query(`SELECT id, code, id_parent, name, names, type, kind, currency_tracking, quantity_tracking FROM ${T.acc} WHERE id_chart = ?`, [idChart]);
	return rows.map((r) => ({ ...r, id: Number(r.id), id_parent: r.id_parent ? Number(r.id_parent) : null }));
}
/** Рахунок за кодом і всі його нащадки */
function subtree(accs, code) {
	const root = accs.find((a) => String(a.code) === String(code));
	if (!root) return null;
	const ids = new Set([root.id]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const a of accs) if (a.id_parent && ids.has(a.id_parent) && !ids.has(a.id)) (ids.add(a.id), (grew = true));
	}
	return { root, ids: [...ids] };
}

/* ═══ Суми за діапазон ═══ */
/**
 * Обороти Дт / Кт за [lo, hi] (lo = null — від початку) за рахунками (або за значенням виміру slot одного рахунку).
 * key(row) → Map(key → { dt, ct, dq, cq })
 */
async function rangeSums(idLedger, lo, hi, { ids = null, slot = null } = {}) {
	const out = new Map();
	const add = (k, dt, ct, dq, cq) => {
		if (!out.has(k)) out.set(k, { dt: D(0), ct: D(0), dq: D(0), cq: D(0) });
		const x = out.get(k);
		x.dt = x.dt.plus(dt || 0);
		x.ct = x.ct.plus(ct || 0);
		x.dq = x.dq.plus(dq || 0);
		x.cq = x.cq.plus(cq || 0);
	};
	if (lo && hi < lo) return out;
	// Повні місяці всередині [lo, hi]
	const fullStart = lo ? (lo.slice(8) === "01" ? lo : nextMonth(lo)) : null;
	const fullEndMonth = isMonthEnd(hi) ? monthStart(hi) : addDays(monthStart(hi), -1).slice(0, 8) + "01";
	const hasFull = !fullStart || fullStart <= fullEndMonth;
	const accSql = ids ? " AND id_account IN (?)" : "";
	if (hasFull) {
		const where = [`id_ledger = ?`, `period <= ?`];
		const params = [idLedger, fullEndMonth];
		if (fullStart) (where.push("period >= ?"), params.push(fullStart));
		const keyCol = slot ? `d${slot}` : "id_account";
		const [rows] = await pool.query(
			`SELECT ${keyCol} AS k, SUM(dt_amount) AS dt, SUM(ct_amount) AS ct, SUM(dt_qty) AS dq, SUM(ct_qty) AS cq FROM ${T.b} WHERE ${where.join(" AND ")}${accSql} GROUP BY ${keyCol}`,
			ids ? [...params, ids] : params
		);
		rows.forEach((r) => add(String(r.k), r.dt, r.ct, r.dq, r.cq));
	}
	// Неповні місяці — з проводок
	const ranges = [];
	if (!hasFull) ranges.push([lo, hi]);
	else {
		if (lo && lo < fullStart) ranges.push([lo, addDays(fullStart, -1)]);
		const after = nextMonth(fullEndMonth);
		if (after <= hi) ranges.push([after, hi]);
	}
	for (const [a, b] of ranges) {
		for (const side of ["dt", "ct"]) {
			const accCol = side === "dt" ? "account_dt" : "account_ct";
			const keyCol = slot ? `COALESCE(${side}${slot}, 0)` : accCol;
			const where = [`id_ledger = ?`, `date_op <= ?`];
			const params = [idLedger, b];
			if (a) (where.push("date_op >= ?"), params.push(a));
			if (ids) (where.push(`${accCol} IN (?)`), params.push(ids));
			const [rows] = await pool.query(`SELECT ${keyCol} AS k, SUM(amount) AS s, COALESCE(SUM(qty), 0) AS q FROM ${T.e} WHERE ${where.join(" AND ")} GROUP BY ${keyCol}`, params);
			rows.forEach((r) => (side === "dt" ? add(String(r.k), r.s, 0, r.q, 0) : add(String(r.k), 0, r.s, 0, r.q)));
		}
	}
	return out;
}
const splitBalance = (net) => (net.sign() >= 0 ? { dt: net, ct: D(0) } : { dt: D(0), ct: net.neg() });

/* ═══ Оборотно-сальдова відомість ═══ */
/** f: id_ledger, from, to, level (0 — усі, 1 — лише верхній рівень, N), zero (показати нульові) */
async function trialBalance(req, f, lang = "en") {
	await ready();
	const l = await ledgerOf(req, f.id_ledger);
	const { from, to } = period(f);
	const accs = await accountsOf(l.id_chart);
	const byId = new Map(accs.map((a) => [a.id, a]));
	const open = await rangeSums(l.id, null, addDays(from, -1));
	const turn = await rangeSums(l.id, from, to);
	const dp = money.decimalsOf(l.currency);
	// Згортання до батьків
	const agg = new Map(accs.map((a) => [a.id, { od: D(0), oc: D(0), td: D(0), tc: D(0) }]));
	const roll = (id, fn) => {
		for (let x = byId.get(id), g = 0; x && g < 30; g++, x = x.id_parent ? byId.get(x.id_parent) : null) fn(agg.get(x.id));
	};
	for (const [k, v] of open) roll(Number(k), (a) => ((a.od = a.od.plus(v.dt)), (a.oc = a.oc.plus(v.ct))));
	for (const [k, v] of turn) roll(Number(k), (a) => ((a.td = a.td.plus(v.dt)), (a.tc = a.tc.plus(v.ct))));
	const depth = (a) => {
		let d = 0;
		for (let x = a; x.id_parent && d < 30; d++) x = byId.get(x.id_parent) || { id_parent: null };
		return d;
	};
	const children = new Set(accs.filter((a) => a.id_parent).map((a) => a.id_parent));
	const level = Math.max(0, parseInt(f.level, 10) || 0);
	const rows = [];
	const tot = { od: D(0), oc: D(0), td: D(0), tc: D(0), cd: D(0), cc: D(0) };
	const sorted = accs.slice().sort((x, y) => String(x.code).localeCompare(String(y.code), undefined, { numeric: true }));
	for (const a of sorted) {
		const d = depth(a);
		if (level && d >= level) continue;
		const v = agg.get(a.id);
		const o = splitBalance(v.od.minus(v.oc));
		const c = splitBalance(v.od.minus(v.oc).plus(v.td).minus(v.tc));
		if (!f.zero && o.dt.isZero() && o.ct.isZero() && v.td.isZero() && v.tc.isZero() && c.dt.isZero() && c.ct.isZero()) continue;
		rows.push({ id: a.id, code: a.code, name: nameOf(a, lang), depth: d, group: children.has(a.id), type: a.type, open_dt: o.dt.toFixed(dp), open_ct: o.ct.toFixed(dp), turn_dt: v.td.toFixed(dp), turn_ct: v.tc.toFixed(dp), close_dt: c.dt.toFixed(dp), close_ct: c.ct.toFixed(dp) });
		// Разом — лише рахунки верхнього рівня (щоб не рахувати двічі)
		if (!a.id_parent) {
			tot.od = tot.od.plus(o.dt);
			tot.oc = tot.oc.plus(o.ct);
			tot.td = tot.td.plus(v.td);
			tot.tc = tot.tc.plus(v.tc);
			tot.cd = tot.cd.plus(c.dt);
			tot.cc = tot.cc.plus(c.ct);
		}
	}
	return {
		ledger: { id: Number(l.id), name: l.name, currency: l.currency },
		from,
		to,
		rows,
		total: { open_dt: tot.od.toFixed(dp), open_ct: tot.oc.toFixed(dp), turn_dt: tot.td.toFixed(dp), turn_ct: tot.tc.toFixed(dp), close_dt: tot.cd.toFixed(dp), close_ct: tot.cc.toFixed(dp) },
	};
}

/* ═══ Картка рахунку ═══ */
/** f: id_ledger, account, from, to, slot, dim (фільтр значення виміру) */
async function accountCard(req, f, lang = "en") {
	if (Array.isArray(f.filters) && f.filters.length) return filteredCard(req, f, lang);
	await ready();
	const l = await ledgerOf(req, f.id_ledger);
	const { from, to } = period(f);
	const accs = await accountsOf(l.id_chart);
	const st = subtree(accs, f.account);
	if (!st) throw httpErr(404, "areports.e.account");
	const dp = money.decimalsOf(l.currency);
	const byId = new Map(accs.map((a) => [a.id, a]));
	const slot = Number(f.slot) || null;
	const dim = Number(f.dim) || null;
	let opening = D(0);
	if (slot && dim) {
		const o = await rangeSums(l.id, null, addDays(from, -1), { ids: st.ids, slot });
		const v = o.get(String(dim));
		if (v) opening = v.dt.minus(v.ct);
	} else {
		const o = await rangeSums(l.id, null, addDays(from, -1), { ids: st.ids });
		for (const v of o.values()) opening = opening.plus(v.dt).minus(v.ct);
	}
	const dimSql = (side) => (slot && dim ? ` AND e.${side}${slot} = ${dim}` : "");
	const [rows] = await pool.query(
		`SELECT * FROM (
		   SELECT e.id, e.id_journal, e.date_op, e.line_no, e.account_ct AS corr, e.amount AS dt, 0 AS ct, e.qty, e.currency, e.amount_cur, e.comment, 'dt' AS side
		     FROM ${T.e} e WHERE e.id_ledger = ? AND e.account_dt IN (?) AND e.date_op BETWEEN ? AND ?${dimSql("dt")}
		   UNION ALL
		   SELECT e.id, e.id_journal, e.date_op, e.line_no, e.account_dt AS corr, 0 AS dt, e.amount AS ct, e.qty, e.currency, e.amount_cur, e.comment, 'ct' AS side
		     FROM ${T.e} e WHERE e.id_ledger = ? AND e.account_ct IN (?) AND e.date_op BETWEEN ? AND ?${dimSql("ct")}
		 ) x ORDER BY x.date_op, x.id_journal, x.line_no, x.side LIMIT ${cap(f) + 1}`,
		[l.id, st.ids, from, to, l.id, st.ids, from, to]
	);
	const truncated = rows.length > cap(f);
	if (truncated) rows.pop();
	const jids = [...new Set(rows.map((r) => Number(r.id_journal)))];
	const js = new Map();
	for (let i = 0; i < jids.length; i += 5000) (await pool.query(`SELECT id, number, description, source_type, source_id FROM ${T.j} WHERE id IN (?)`, [jids.slice(i, i + 5000)]))[0].forEach((j) => js.set(Number(j.id), j));
	let run = opening;
	let td = D(0);
	let tc = D(0);
	const out = rows.map((r) => {
		run = run.plus(r.dt).minus(r.ct);
		td = td.plus(r.dt);
		tc = tc.plus(r.ct);
		const j = js.get(Number(r.id_journal)) || {};
		const c = byId.get(Number(r.corr));
		return {
			id_journal: Number(r.id_journal),
			date: ymd(r.date_op),
			number: j.number,
			description: [j.description, r.comment].filter(Boolean).join(" · "),
			corr: c ? c.code : "?",
			corr_name: c ? nameOf(c, lang) : "",
			dt: Number(r.dt) ? D(r.dt).toFixed(dp) : "",
			ct: Number(r.ct) ? D(r.ct).toFixed(dp) : "",
			qty: r.qty == null ? null : String(r.qty),
			currency: r.currency,
			amount_cur: r.amount_cur == null ? null : String(r.amount_cur),
			balance: run.toFixed(dp),
		};
	});
	const o = splitBalance(opening);
	// Закриття рахуємо з сум, а не з обрізаного списку
	let closing = opening;
	const tsum = slot && dim ? (await rangeSums(l.id, from, to, { ids: st.ids, slot })).get(String(dim)) : null;
	if (slot && dim) closing = closing.plus(tsum ? tsum.dt.minus(tsum.ct) : 0);
	else for (const v of (await rangeSums(l.id, from, to, { ids: st.ids })).values()) closing = closing.plus(v.dt).minus(v.ct);
	const c = splitBalance(closing);
	return {
		ledger: { id: Number(l.id), name: l.name, currency: l.currency },
		account: { code: st.root.code, name: nameOf(st.root, lang) },
		from,
		to,
		opening: { dt: o.dt.toFixed(dp), ct: o.ct.toFixed(dp) },
		rows: out,
		turnover: { dt: td.toFixed(dp), ct: tc.toFixed(dp) },
		closing: { dt: c.dt.toFixed(dp), ct: c.ct.toFixed(dp) },
		truncated,
	};
}

/* ═══ Аналіз рахунку: обороти з кореспондуючими рахунками ═══ */
async function accountAnalysis(req, f, lang = "en") {
	await ready();
	const l = await ledgerOf(req, f.id_ledger);
	const { from, to } = period(f);
	const accs = await accountsOf(l.id_chart);
	const st = subtree(accs, f.account);
	if (!st) throw httpErr(404, "areports.e.account");
	const byId = new Map(accs.map((a) => [a.id, a]));
	const dp = money.decimalsOf(l.currency);
	const [dtRows] = await pool.query(`SELECT account_ct AS corr, SUM(amount) AS s FROM ${T.e} WHERE id_ledger = ? AND account_dt IN (?) AND date_op BETWEEN ? AND ? GROUP BY account_ct`, [l.id, st.ids, from, to]);
	const [ctRows] = await pool.query(`SELECT account_dt AS corr, SUM(amount) AS s FROM ${T.e} WHERE id_ledger = ? AND account_ct IN (?) AND date_op BETWEEN ? AND ? GROUP BY account_dt`, [l.id, st.ids, from, to]);
	const map = new Map();
	const put = (corr, side, s) => {
		if (!map.has(corr)) map.set(corr, { dt: D(0), ct: D(0) });
		map.get(corr)[side] = map.get(corr)[side].plus(s);
	};
	dtRows.forEach((r) => put(Number(r.corr), "dt", r.s));
	ctRows.forEach((r) => put(Number(r.corr), "ct", r.s));
	let opening = D(0);
	for (const v of (await rangeSums(l.id, null, addDays(from, -1), { ids: st.ids })).values()) opening = opening.plus(v.dt).minus(v.ct);
	let td = D(0);
	let tc = D(0);
	const rows = [...map.entries()]
		.map(([id, v]) => {
			td = td.plus(v.dt);
			tc = tc.plus(v.ct);
			const a = byId.get(id);
			return { code: a ? a.code : "?", name: a ? nameOf(a, lang) : "", dt: v.dt.toFixed(dp), ct: v.ct.toFixed(dp) };
		})
		.sort((x, y) => String(x.code).localeCompare(String(y.code), undefined, { numeric: true }));
	const o = splitBalance(opening);
	const c = splitBalance(opening.plus(td).minus(tc));
	return {
		ledger: { id: Number(l.id), name: l.name, currency: l.currency },
		account: { code: st.root.code, name: nameOf(st.root, lang) },
		from,
		to,
		opening: { dt: o.dt.toFixed(dp), ct: o.ct.toFixed(dp) },
		rows,
		turnover: { dt: td.toFixed(dp), ct: tc.toFixed(dp) },
		closing: { dt: c.dt.toFixed(dp), ct: c.ct.toFixed(dp) },
	};
}

/* ═══ Аналіз за виміром ═══ */
/** f: id_ledger, account (код робочого рахунку з вимірами), slot (1..5), from, to */
async function dimensionAnalysis(req, f, lang = "en") {
	await ready();
	const l = await ledgerOf(req, f.id_ledger);
	const { from, to } = period(f);
	const accs = await accountsOf(l.id_chart);
	const st = subtree(accs, f.account);
	if (!st) throw httpErr(404, "areports.e.account");
	const [dims] = await pool.query(`SELECT d.slot, t.code, t.name, t.is_system FROM ${T.ad} d JOIN ${T.dt} t ON t.id = d.id_type WHERE d.id_account = ? ORDER BY d.slot`, [st.root.id]);
	const slot = Number(f.slot) || (dims[0] && dims[0].slot);
	const dim = dims.find((d) => Number(d.slot) === Number(slot));
	if (!dim) throw httpErr(400, "areports.e.no_dims");
	const dp = money.decimalsOf(l.currency);
	const open = await rangeSums(l.id, null, addDays(from, -1), { ids: st.ids, slot });
	const turn = await rangeSums(l.id, from, to, { ids: st.ids, slot });
	const keys = new Set([...open.keys(), ...turn.keys()]);
	const names = await require("./charts").resolve(dim.code, [...keys].map(Number).filter(Boolean), lang);
	const rows = [];
	const tot = { od: D(0), oc: D(0), td: D(0), tc: D(0), cd: D(0), cc: D(0) };
	for (const k of keys) {
		const o = open.get(k) || { dt: D(0), ct: D(0) };
		const t = turn.get(k) || { dt: D(0), ct: D(0) };
		const ob = splitBalance(o.dt.minus(o.ct));
		const cb = splitBalance(o.dt.minus(o.ct).plus(t.dt).minus(t.ct));
		if (!f.zero && ob.dt.isZero() && ob.ct.isZero() && t.dt.isZero() && t.ct.isZero()) continue;
		tot.od = tot.od.plus(ob.dt);
		tot.oc = tot.oc.plus(ob.ct);
		tot.td = tot.td.plus(t.dt);
		tot.tc = tot.tc.plus(t.ct);
		tot.cd = tot.cd.plus(cb.dt);
		tot.cc = tot.cc.plus(cb.ct);
		rows.push({ id: Number(k), name: Number(k) ? names.get(Number(k)) || `#${k}` : null, open_dt: ob.dt.toFixed(dp), open_ct: ob.ct.toFixed(dp), turn_dt: t.dt.toFixed(dp), turn_ct: t.ct.toFixed(dp), close_dt: cb.dt.toFixed(dp), close_ct: cb.ct.toFixed(dp) });
	}
	rows.sort((x, y) => (x.id ? 0 : 1) - (y.id ? 0 : 1) || String(x.name).localeCompare(String(y.name)));
	return {
		ledger: { id: Number(l.id), name: l.name, currency: l.currency },
		account: { code: st.root.code, name: nameOf(st.root, lang) },
		dims: dims.map((d) => ({ slot: Number(d.slot), code: d.code, name: d.is_system ? null : d.name })),
		slot: Number(slot),
		dim_code: dim.code,
		from,
		to,
		rows,
		total: { open_dt: tot.od.toFixed(dp), open_ct: tot.oc.toFixed(dp), turn_dt: tot.td.toFixed(dp), turn_ct: tot.tc.toFixed(dp), close_dt: tot.cd.toFixed(dp), close_ct: tot.cc.toFixed(dp) },
	};
}


/* ═══ Реєстр первинних документів: проведені операції за період, згруповані за документом-джерелом ═══ */
async function documentsRegister(req, f) {
	await ready();
	const l = await ledgerOf(req, f.id_ledger);
	const { from, to } = period(f);
	const dp = money.decimalsOf(l.currency);
	const where = ["j.id_ledger = ?", "j.status = 'posted'", "COALESCE(j.date_doc, j.date_op) BETWEEN ? AND ?", "j.reversal_of IS NULL", "j.reversed_by IS NULL"];
	const args = [l.id, from, to];
	if (f.op_type) (where.push("j.op_type = ?"), args.push(String(f.op_type).slice(0, 32)));
	const [rows] = await pool.query(
		`SELECT j.source_type, j.source_id, j.op_type, MIN(COALESCE(j.date_doc, j.date_op)) AS date_doc, MIN(j.id) AS id_journal, COUNT(*) AS n,
		        SUM(j.total) AS total, SUBSTRING_INDEX(GROUP_CONCAT(j.description ORDER BY j.id SEPARATOR '\n'), '\n', 1) AS description,
		        GROUP_CONCAT(j.number ORDER BY j.id SEPARATOR ', ') AS numbers
		   FROM ${T.j} j WHERE ${where.join(" AND ")}
		  GROUP BY j.source_type, j.source_id, j.op_type ORDER BY date_doc, id_journal LIMIT ${cap(f) + 1}`,
		args
	);
	const truncated = rows.length > cap(f);
	if (truncated) rows.pop();
	const [types] = await pool.query(`SELECT op_type, COUNT(*) AS n FROM ${T.j} WHERE id_ledger = ? AND status = 'posted' AND COALESCE(date_doc, date_op) BETWEEN ? AND ? GROUP BY op_type ORDER BY op_type`, [l.id, from, to]);
	return {
		ledger: { id: Number(l.id), name: l.name, currency: l.currency },
		from,
		to,
		op_types: types.map((t) => t.op_type).filter(Boolean),
		rows: rows.map((r) => ({ date: ymd(r.date_doc), source_type: r.source_type || "", source_id: r.source_id ? String(r.source_id) : "", op_type: r.op_type || "", description: r.description || "", numbers: r.numbers || "", id_journal: Number(r.id_journal), count: Number(r.n), total: D(r.total || 0).toFixed(dp) })),
		total: rows.reduce((a, r) => a.plus(r.total || 0), D(0)).toFixed(dp),
		truncated,
	};
}

/* ═══ Фінансовий результат: обороти рахунків доходів і витрат за період (без проводок закриття), розшифровка — картка ═══ */
async function finResult(req, f, lang = "en") {
	await ready();
	const l = await ledgerOf(req, f.id_ledger);
	const { from, to } = period(f);
	const dp = money.decimalsOf(l.currency);
	const [rows] = await pool.query(
		`SELECT a.id, a.code, a.type, a.name, a.names, SUM(x.dt) AS dt, SUM(x.ct) AS ct FROM (
		   SELECT e.account_dt AS id_account, e.amount AS dt, 0 AS ct, e.id_journal FROM ${T.e} e WHERE e.id_ledger = ? AND e.date_op BETWEEN ? AND ?
		   UNION ALL
		   SELECT e.account_ct, 0, e.amount, e.id_journal FROM ${T.e} e WHERE e.id_ledger = ? AND e.date_op BETWEEN ? AND ?
		 ) x JOIN ${T.acc} a ON a.id = x.id_account JOIN ${T.j} j ON j.id = x.id_journal
		  WHERE a.type IN ('income', 'expense') AND COALESCE(j.source_type, '') NOT IN ('close_result', 'close_year')
		  GROUP BY a.id, a.code, a.type, a.name, a.names ORDER BY a.type DESC, a.code`,
		[l.id, from, to, l.id, from, to]
	);
	let income = D(0);
	let expense = D(0);
	const out = rows.map((r) => {
		const v = r.type === "income" ? D(r.ct).minus(r.dt) : D(r.dt).minus(r.ct);
		if (r.type === "income") income = income.plus(v);
		else expense = expense.plus(v);
		return { code: r.code, name: nameOf(r, lang), type: r.type, amount: v.toFixed(dp) };
	});
	return { ledger: { id: Number(l.id), name: l.name, currency: l.currency }, from, to, rows: out, income: income.toFixed(dp), expense: expense.toFixed(dp), result: income.minus(expense).toFixed(dp) };
}

/* ═══ Фільтри за вимірами ═══ */
/** Слоти вимірів рахунків плану: Map(код типу → Map(слот → [id рахунків])) */
async function dimMap(idChart) {
	const [rows] = await pool.query(`SELECT d.id_account, d.slot, t.code FROM ${T.ad} d JOIN ${T.dt} t ON t.id = d.id_type JOIN ${T.acc} a ON a.id = d.id_account WHERE a.id_chart = ?`, [idChart]);
	const out = new Map();
	for (const r of rows) {
		if (!out.has(r.code)) out.set(r.code, new Map());
		const m = out.get(r.code);
		const s = Number(r.slot);
		if (!m.has(s)) m.set(s, []);
		m.get(s).push(Number(r.id_account));
	}
	return out;
}
function filtersOf(dims, f) {
	return (Array.isArray(f.filters) ? f.filters : [])
		.filter((x) => x && x.type && Number(x.id))
		.slice(0, 5)
		.map((x) => {
			if (!dims.has(x.type)) throw httpErr(400, "areports.e.no_dims");
			return { type: x.type, id: Number(x.id) };
		});
}
/** Умова "рахунок сторони має вимір type зі значенням id" для кожного фільтра: { sql, params } */
function sideFilter(dims, filters, accCol, dimCol) {
	const parts = [];
	const params = [];
	for (const x of filters) {
		const or = [];
		for (const [slot, ids] of dims.get(x.type)) {
			or.push(`(${accCol} IN (?) AND ${dimCol(slot)} = ?)`);
			params.push(ids, x.id);
		}
		parts.push(`(${or.join(" OR ")})`);
	}
	return { sql: parts.length ? " AND " + parts.join(" AND ") : "", params };
}
/** Значення виміру type рядка: CASE за рахунками, у яких він є */
function dimExpr(dims, type, accCol, dimCol) {
	const params = [];
	const when = [];
	for (const [slot, ids] of dims.get(type)) {
		when.push(`WHEN ${accCol} IN (?) THEN COALESCE(${dimCol(slot)}, 0)`);
		params.push(ids);
	}
	return { sql: `CASE ${when.join(" ")} ELSE 0 END`, params };
}
/** Поділ [lo, hi] на повні місяці (підсумки) і неповні краї (проводки): { full: [з, по] | null, parts: [[з, по]] } */
function splitRange(lo, hi) {
	if (lo && hi < lo) return { full: null, parts: [] };
	const start = lo ? (lo.slice(8) === "01" ? lo : nextMonth(lo)) : null;
	const end = isMonthEnd(hi) ? monthStart(hi) : monthStart(addDays(monthStart(hi), -1));
	if (start && start > end) return { full: null, parts: [[lo, hi]] };
	const parts = [];
	if (lo && lo < start) parts.push([lo, addDays(start, -1)]);
	const after = nextMonth(end);
	if (after <= hi) parts.push([after, hi]);
	return { full: [start, end], parts };
}
/**
 * Обороти за рахунками ids і ключами: рахунок, значення вимірів types, валюта (currency).
 * → Map(ключ → { account, v: [id…], currency, dt, ct, dq, cq, dc, cc })
 */
async function groupedSums(idLedger, lo, hi, { ids, dims, types, filters, currency }) {
	const out = new Map();
	const add = (r) => {
		const v = types.map((_, i) => Number(r[`k${i}`]) || 0);
		const cur = currency ? r.cur || "" : "";
		const key = [r.acc, ...v, cur].join("|");
		if (!out.has(key)) out.set(key, { account: Number(r.acc), v, currency: cur, dt: D(0), ct: D(0), dq: D(0), cq: D(0), dc: D(0), cc: D(0) });
		const x = out.get(key);
		for (const k of ["dt", "ct", "dq", "cq", "dc", "cc"]) x[k] = x[k].plus(r[k] || 0);
	};
	if (!ids.length) return out;
	const { full, parts } = splitRange(lo, hi);
	if (full) {
		const col = (s) => `d${s}`;
		const ks = types.map((t) => dimExpr(dims, t, "id_account", col));
		const fl = sideFilter(dims, filters, "id_account", col);
		const [rows] = await pool.query(
			`SELECT acc, ${types.map((_, i) => `k${i}, `).join("")}${currency ? "cur, " : ""}SUM(dt) AS dt, SUM(ct) AS ct, SUM(dq) AS dq, SUM(cq) AS cq, SUM(dc) AS dc, SUM(cc) AS cc FROM (
			   SELECT id_account AS acc, ${ks.map((k, i) => `${k.sql} AS k${i}, `).join("")}currency AS cur, dt_amount AS dt, ct_amount AS ct, dt_qty AS dq, ct_qty AS cq, dt_cur AS dc, ct_cur AS cc
			     FROM ${T.b} WHERE id_ledger = ? AND id_account IN (?) AND period <= ?${full[0] ? " AND period >= ?" : ""}${fl.sql}
			 ) x GROUP BY acc${types.map((_, i) => `, k${i}`).join("")}${currency ? ", cur" : ""}`,
			[...ks.flatMap((k) => k.params), idLedger, ids, full[1], ...(full[0] ? [full[0]] : []), ...fl.params]
		);
		rows.forEach(add);
	}
	for (const [a, b] of parts)
		for (const side of ["dt", "ct"]) {
			const acc = `account_${side}`;
			const col = (s) => `${side}${s}`;
			const ks = types.map((t) => dimExpr(dims, t, acc, col));
			const fl = sideFilter(dims, filters, acc, col);
			const [rows] = await pool.query(
				`SELECT acc, ${types.map((_, i) => `k${i}, `).join("")}${currency ? "cur, " : ""}SUM(s) AS s, SUM(q) AS q, SUM(c) AS c FROM (
				   SELECT ${acc} AS acc, ${ks.map((k, i) => `${k.sql} AS k${i}, `).join("")}COALESCE(currency, '') AS cur, amount AS s, COALESCE(qty, 0) AS q, COALESCE(amount_cur, 0) AS c
				     FROM ${T.e} WHERE id_ledger = ? AND ${acc} IN (?) AND date_op <= ?${a ? " AND date_op >= ?" : ""}${fl.sql}
				 ) x GROUP BY acc${types.map((_, i) => `, k${i}`).join("")}${currency ? ", cur" : ""}`,
				[...ks.flatMap((k) => k.params), idLedger, ids, b, ...(a ? [a] : []), ...fl.params]
			);
			rows.forEach((r) => add({ ...r, [side]: r.s, [side === "dt" ? "dq" : "cq"]: r.q, [side === "dt" ? "dc" : "cc"]: r.c }));
		}
	return out;
}
/** Рахунки за списком кодів "36, 63" (з підрахунками); порожньо — усі */
function accountsByCodes(accs, codes) {
	const list = String(codes || "").split(/[\s,;]+/).filter(Boolean);
	if (!list.length) return accs.map((a) => a.id);
	const out = new Set();
	for (const c of list) {
		const st = subtree(accs, c);
		if (!st) throw httpErr(404, "areports.e.account_code", { code: c });
		st.ids.forEach((id) => out.add(id));
	}
	return [...out];
}

/* ═══ Відомість за вимірами ═══ */
const PRESETS = new Map();
function registerPresets(chartCode, list) {
	PRESETS.set(chartCode, list);
}
registerPresets("generic_ifrs", [
	{ code: "clients", group: ["client"] },
	{ code: "suppliers", group: ["supplier"] },
	{ code: "contracts", group: ["contract"] },
	{ code: "warehouses", group: ["warehouse", "product"] },
	{ code: "employees", group: ["employee"] },
	{ code: "money", group: ["money_account"], currency: true },
]);
/** Набори відомостей для книги: лише ті, чиї виміри й рахунки є в плані */
async function presets(req, idLedger, lang = "en") {
	await ready();
	const l = await ledgerOf(req, idLedger);
	const [[c]] = await pool.query(`SELECT code FROM \`${P}accounting_charts\` WHERE id = ?`, [l.id_chart]);
	const dims = await dimMap(l.id_chart);
	const accs = await accountsOf(l.id_chart);
	const list = (PRESETS.get(c ? c.code : "") || []).filter((p) => (p.group || []).every((g) => dims.has(g)));
	return {
		presets: list.map((p) => ({ code: p.code, name: p.names ? p.names[lang] || p.names.en : null, group: p.group || [], accounts: String(p.accounts || "").split(",").filter((x) => x && accs.some((a) => String(a.code) === x)).join(", "), currency: !!p.currency })),
		dims: [...dims.keys()],
	};
}
/** f: id_ledger, from, to, group: [тип1, тип2?], accounts: "36, 63", filters, currency, zero */
async function statement(req, f, lang = "en") {
	await ready();
	const l = await ledgerOf(req, f.id_ledger);
	const { from, to } = period(f);
	const dims = await dimMap(l.id_chart);
	const types = [...new Set((Array.isArray(f.group) ? f.group : []).filter(Boolean))].slice(0, 2);
	if (types.some((t) => !dims.has(t))) throw httpErr(400, "areports.e.no_dims");
	const filters = filtersOf(dims, f);
	const accs = await accountsOf(l.id_chart);
	const byId = new Map(accs.map((a) => [a.id, a]));
	// Рахунки, у яких є хоча б перший вимір; без групування — усі вказані
	const withDim = types.length ? new Set([...dims.get(types[0]).values()].flat()) : null;
	const ids = accountsByCodes(accs, f.accounts).filter((id) => !withDim || withDim.has(id));
	const opt = { ids, dims, types, filters, currency: !!f.currency };
	const open = await groupedSums(l.id, null, addDays(from, -1), opt);
	const turn = await groupedSums(l.id, from, to, opt);
	const names = [];
	const all = [...open.values(), ...turn.values()];
	for (const [i, t] of types.entries()) names.push(await require("./charts").resolve(t, [...new Set(all.map((x) => x.v[i]).filter(Boolean))], lang));
	const dp = money.decimalsOf(l.currency);
	const zero = { dt: D(0), ct: D(0), dq: D(0), cq: D(0), dc: D(0), cc: D(0) };
	const tot = { od: D(0), oc: D(0), td: D(0), tc: D(0), cd: D(0), cc: D(0) };
	const rows = [];
	for (const key of new Set([...open.keys(), ...turn.keys()])) {
		const o = open.get(key) || zero;
		const t = turn.get(key) || zero;
		const head = open.get(key) || turn.get(key);
		const ob = splitBalance(o.dt.minus(o.ct));
		const cb = splitBalance(o.dt.minus(o.ct).plus(t.dt).minus(t.ct));
		const oq = o.dq.minus(o.cq);
		const cq = oq.plus(t.dq).minus(t.cq);
		if (!f.zero && [ob.dt, ob.ct, t.dt, t.ct, oq, t.dq, t.cq].every((x) => x.isZero())) continue;
		for (const [k, v] of [["od", ob.dt], ["oc", ob.ct], ["td", t.dt], ["tc", t.ct], ["cd", cb.dt], ["cc", cb.ct]]) tot[k] = tot[k].plus(v);
		const a = byId.get(head.account);
		const row = {
			values: types.map((x, i) => ({ type: x, id: head.v[i], name: head.v[i] ? names[i].get(head.v[i]) || `#${head.v[i]}` : null })),
			account: a ? a.code : "?", account_name: a ? nameOf(a, lang) : "",
			open_dt: ob.dt.toFixed(dp), open_ct: ob.ct.toFixed(dp), turn_dt: t.dt.toFixed(dp), turn_ct: t.ct.toFixed(dp), close_dt: cb.dt.toFixed(dp), close_ct: cb.ct.toFixed(dp),
		};
		if (![oq, t.dq, t.cq, cq].every((x) => x.isZero())) row.qty = { open: oq.toString(), dt: t.dq.toString(), ct: t.cq.toString(), close: cq.toString() };
		if (f.currency && head.currency) {
			const oc = o.dc.minus(o.cc);
			row.cur = { currency: head.currency, open: oc.toFixed(2), dt: t.dc.toFixed(2), ct: t.cc.toFixed(2), close: oc.plus(t.dc).minus(t.cc).toFixed(2) };
		}
		rows.push(row);
	}
	const label = (r) => r.values.map((v) => (v.id ? v.name : "\uffff")).join("\u0001") + "\u0001" + r.account;
	rows.sort((x, y) => label(x).localeCompare(label(y), undefined, { numeric: true }));
	const truncated = rows.length > 5000;
	return {
		ledger: { id: Number(l.id), name: l.name, currency: l.currency }, from, to, group: types, currency: !!f.currency,
		has_qty: rows.some((r) => r.qty),
		rows: truncated ? rows.slice(0, 5000) : rows,
		truncated,
		total: { open_dt: tot.od.toFixed(dp), open_ct: tot.oc.toFixed(dp), turn_dt: tot.td.toFixed(dp), turn_ct: tot.tc.toFixed(dp), close_dt: tot.cd.toFixed(dp), close_ct: tot.cc.toFixed(dp) },
	};
}

/** Картка рахунку з фільтрами за вимірами */
async function filteredCard(req, f, lang = "en") {
	await ready();
	const l = await ledgerOf(req, f.id_ledger);
	const { from, to } = period(f);
	const accs = await accountsOf(l.id_chart);
	const st = subtree(accs, f.account);
	if (!st) throw httpErr(404, "areports.e.account");
	const dims = await dimMap(l.id_chart);
	const filters = filtersOf(dims, f);
	const byId = new Map(accs.map((a) => [a.id, a]));
	const dp = money.decimalsOf(l.currency);
	const sum = async (lo, hi) => {
		let dt = D(0);
		let ct = D(0);
		for (const v of (await groupedSums(l.id, lo, hi, { ids: st.ids, dims, types: [], filters, currency: false })).values()) ((dt = dt.plus(v.dt)), (ct = ct.plus(v.ct)));
		return { dt, ct };
	};
	const op = await sum(null, addDays(from, -1));
	const tn = await sum(from, to);
	const opening = op.dt.minus(op.ct);
	const part = (side) => {
		const fl = sideFilter(dims, filters, `e.account_${side}`, (s) => `e.${side}${s}`);
		const other = side === "dt" ? "ct" : "dt";
		return {
			sql: `SELECT e.id_journal, e.date_op, e.line_no, e.account_${other} AS corr, ${side === "dt" ? "e.amount" : "0"} AS dt, ${side === "ct" ? "e.amount" : "0"} AS ct, e.qty, e.currency, e.amount_cur, e.comment, '${side}' AS side
			        FROM ${T.e} e WHERE e.id_ledger = ? AND e.account_${side} IN (?) AND e.date_op BETWEEN ? AND ?${fl.sql}`,
			params: [l.id, st.ids, from, to, ...fl.params],
		};
	};
	const a = part("dt");
	const b = part("ct");
	const [rows] = await pool.query(`SELECT x.*, j.number, j.description FROM (${a.sql} UNION ALL ${b.sql}) x JOIN ${T.j} j ON j.id = x.id_journal ORDER BY x.date_op, x.id_journal, x.line_no, x.side LIMIT 5001`, [...a.params, ...b.params]);
	const truncated = rows.length > 5000;
	if (truncated) rows.pop();
	let run = opening;
	const ob = splitBalance(opening);
	const cb = splitBalance(opening.plus(tn.dt).minus(tn.ct));
	return {
		ledger: { id: Number(l.id), name: l.name, currency: l.currency },
		account: { code: st.root.code, name: nameOf(st.root, lang) },
		from,
		to,
		opening: { dt: ob.dt.toFixed(dp), ct: ob.ct.toFixed(dp) },
		rows: rows.map((r) => {
			run = run.plus(r.dt).minus(r.ct);
			const c = byId.get(Number(r.corr));
			return { id_journal: Number(r.id_journal), date: ymd(r.date_op), number: r.number, description: [r.description, r.comment].filter(Boolean).join(" · "), corr: c ? c.code : "?", corr_name: c ? nameOf(c, lang) : "", dt: Number(r.dt) ? D(r.dt).toFixed(dp) : "", ct: Number(r.ct) ? D(r.ct).toFixed(dp) : "", qty: r.qty == null ? null : String(r.qty), currency: r.currency, amount_cur: r.amount_cur == null ? null : String(r.amount_cur), balance: run.toFixed(dp) };
		}),
		turnover: { dt: tn.dt.toFixed(dp), ct: tn.ct.toFixed(dp) },
		closing: { dt: cb.dt.toFixed(dp), ct: cb.ct.toFixed(dp) },
		truncated,
	};
}

/* ═══ Журнал реєстрації господарських операцій ═══ */
/** f: id_ledger, from, to, accounts (коди: рахунок з будь-якої сторони), filters */
async function registration(req, f, lang = "en") {
	await ready();
	const l = await ledgerOf(req, f.id_ledger);
	const { from, to } = period(f);
	const accs = await accountsOf(l.id_chart);
	const byId = new Map(accs.map((a) => [a.id, a]));
	const dims = await dimMap(l.id_chart);
	const filters = filtersOf(dims, f);
	const where = ["e.id_ledger = ?", "e.date_op BETWEEN ? AND ?"];
	const params = [l.id, from, to];
	if (String(f.accounts || "").trim()) {
		const ids = accountsByCodes(accs, f.accounts);
		where.push("(e.account_dt IN (?) OR e.account_ct IN (?))");
		params.push(ids, ids);
	}
	for (const x of filters) {
		const d = sideFilter(dims, [x], "e.account_dt", (s) => `e.dt${s}`);
		const c = sideFilter(dims, [x], "e.account_ct", (s) => `e.ct${s}`);
		where.push(`((1 = 1${d.sql}) OR (1 = 1${c.sql}))`);
		params.push(...d.params, ...c.params);
	}
	const dp = money.decimalsOf(l.currency);
	const [[t]] = await pool.query(`SELECT COUNT(*) AS n, COALESCE(SUM(e.amount), 0) AS s FROM ${T.e} e WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(
		`SELECT e.id_journal, e.line_no, e.date_op, e.account_dt, e.account_ct, e.amount, e.currency, e.amount_cur, e.qty, e.comment, j.number, j.description, j.source_type, j.source_id, j.date_doc
		   FROM ${T.e} e JOIN ${T.j} j ON j.id = e.id_journal WHERE ${where.join(" AND ")} ORDER BY e.date_op, e.id_journal, e.line_no LIMIT ${cap(f)}`,
		params
	);
	const acc = (id) => {
		const a = byId.get(Number(id));
		return a ? { code: a.code, name: nameOf(a, lang) } : { code: "?", name: "" };
	};
	return {
		ledger: { id: Number(l.id), name: l.name, currency: l.currency }, from, to,
		rows: rows.map((r) => ({ id_journal: Number(r.id_journal), date: ymd(r.date_op), number: r.number, date_doc: ymd(r.date_doc), source: r.source_type ? `${r.source_type}${r.source_id ? " #" + r.source_id : ""}` : "", description: [r.description, r.comment].filter(Boolean).join(" · "), dt: acc(r.account_dt), ct: acc(r.account_ct), amount: D(r.amount).toFixed(dp), currency: r.currency, amount_cur: r.amount_cur == null ? null : String(r.amount_cur), qty: r.qty == null ? null : String(r.qty) })),
		count: Number(t.n),
		total: D(t.s).toFixed(dp),
		truncated: Number(t.n) > rows.length,
	};
}

/* ═══ Головна книга ═══ */
/**
 * За місяцями: сальдо на початок, обороти дебету в розрізі кореспондуючих рахунків, обороти дебету і кредиту, сальдо на кінець.
 * f: id_ledger, from, to, accounts (порожньо — усі рахунки верхнього рівня з рухом чи залишком). Обороти всередині рахунку
 * (між його субрахунками) входять в обидві сторони, як в ОСВ.
 */
async function generalLedger(req, f, lang = "en") {
	await ready();
	const l = await ledgerOf(req, f.id_ledger);
	const p = period(f);
	const from = monthStart(p.from);
	const to = addDays(nextMonth(p.to), -1);
	const accs = await accountsOf(l.id_chart);
	const byId = new Map(accs.map((a) => [a.id, a]));
	const codes = String(f.accounts || "").split(/[\s,;]+/).filter(Boolean);
	const roots = codes.length
		? codes.map((c) => {
				const st = subtree(accs, c);
				if (!st) throw httpErr(404, "areports.e.account_code", { code: c });
				return st;
			})
		: accs.filter((a) => !a.id_parent).map((a) => subtree(accs, a.code));
	const top = (id) => {
		let a = byId.get(id);
		for (let g = 0; a && a.id_parent && g < 30; g++) a = byId.get(a.id_parent);
		return a ? a.code : "?";
	};
	const open = await rangeSums(l.id, null, addDays(from, -1));
	const [rows] = await pool.query(`SELECT DATE_FORMAT(date_op, '%Y-%m') AS m, account_dt, account_ct, SUM(amount) AS s FROM ${T.e} WHERE id_ledger = ? AND date_op BETWEEN ? AND ? GROUP BY m, account_dt, account_ct ORDER BY m`, [l.id, from, to]);
	const dp = money.decimalsOf(l.currency);
	const months = [];
	for (let m = from; m <= to; m = nextMonth(m)) months.push(m.slice(0, 7));
	const out = [];
	for (const st of roots) {
		const ids = new Set(st.ids);
		let bal = D(0);
		for (const [k, v] of open) if (ids.has(Number(k))) bal = bal.plus(v.dt).minus(v.ct);
		const corr = new Set();
		const list = months.map((m) => ({ m, by: new Map(), dt: D(0), ct: D(0) }));
		const at = new Map(list.map((x) => [x.m, x]));
		for (const r of rows) {
			const x = at.get(r.m);
			if (!x) continue;
			if (ids.has(Number(r.account_dt))) {
				const c = top(Number(r.account_ct));
				corr.add(c);
				x.by.set(c, (x.by.get(c) || D(0)).plus(r.s));
				x.dt = x.dt.plus(r.s);
			}
			if (ids.has(Number(r.account_ct))) x.ct = x.ct.plus(r.s);
		}
		if (!codes.length && bal.isZero() && list.every((x) => x.dt.isZero() && x.ct.isZero())) continue;
		const heads = [...corr].sort((x, y) => String(x).localeCompare(String(y), undefined, { numeric: true }));
		out.push({
			code: st.root.code,
			name: nameOf(st.root, lang),
			corr: heads,
			months: list.map((x) => {
				const o = splitBalance(bal);
				bal = bal.plus(x.dt).minus(x.ct);
				const c = splitBalance(bal);
				return { month: x.m, open_dt: o.dt.toFixed(dp), open_ct: o.ct.toFixed(dp), by: heads.map((h) => (x.by.get(h) || D(0)).toFixed(dp)), dt: x.dt.toFixed(dp), ct: x.ct.toFixed(dp), close_dt: c.dt.toFixed(dp), close_ct: c.ct.toFixed(dp) };
			}),
		});
	}
	return { ledger: { id: Number(l.id), name: l.name, currency: l.currency }, from, to, accounts: out };
}

module.exports = { ready, rangeSums, trialBalance, accountCard, accountAnalysis, dimensionAnalysis, documentsRegister, finResult, registerPresets, presets, statement, registration, generalLedger, _test: { splitRange, sideFilter, dimExpr, accountsByCodes } };
