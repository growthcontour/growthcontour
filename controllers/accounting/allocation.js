"use strict";

/**
 * Розподіл витрат і собівартість послуг (Облік → Розподіл витрат).
 *
 *   <prefix>accounting_allocations — правила організації, виконуються по черзі у кроці закриття місяця "costs":
 *     kind distribute — сальдо рахунків-джерел (загальновиробничі, адміністративні) розподіляється на підрозділи й проєкти
 *       рахунку-отримувача пропорційно базі:
 *         turnover — дебетовий (витрати) або кредитовий (дохід) оборот рахунків base_accounts за місяць;
 *         time     — підтверджені години проєктів за місяць;
 *         shares   — задані частки;
 *       постійні витрати (behavior fixed): розподіляється частка факт / база за нормальної потужності (normal_base, не більше
 *       100 %), нерозподілена решта — на account_rest (собівартість періоду); змінні — повністю
 *     kind close — сальдо джерел (незавершене виробництво) переноситься на рахунок-отримувач з тими самими вимірами:
 *       собівартість послуг і проєктів; only_done — лише завершені проєкти, решта лишається незавершеним виробництвом
 *     only_unassigned — брати лише суми без проєкту (розподіл у межах того самого рахунку)
 *   <prefix>accounting_cost_plans  — план витрат: місяць × рахунок × підрозділ × проєкт
 *
 * Розрахунок (plan) — у пам'яті: наступне правило бачить результат попереднього, базу беруть до розподілів.
 * Право accounting.closing: view — правила, розрахунок, звіти; edit — правила і план.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	r: `\`${P}accounting_allocations\``, pl: `\`${P}accounting_cost_plans\``, b: `\`${P}accounting_balances\``, acc: `\`${P}accounting_accounts\``, e: `\`${P}accounting_entries\``, j: `\`${P}accounting_journal\``,
	ad: `\`${P}accounting_accounts_dimensions\``, dt: `\`${P}accounting_dimension_types\``, led: `\`${P}accounting_ledgers\``, ch: `\`${P}accounting_charts\``, pr: `\`${P}projects\``, dep: `\`${P}company_departments\``, tt: `\`${P}tasks_time\``, org: `\`${P}organizations\``,
};
const { D } = money;
const KINDS = ["distribute", "close"];
const BASES = ["turnover", "time", "shares"];
const SOURCE = "cost_allocation";
const SLOTS = [1, 2, 3, 4, 5];
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isPeriod = (p) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ""));
const parse = (v, d) => (v && typeof v === "object" ? v : JSON.parse(v || "null") || d);
const maskOf = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);
const matches = (mask, code) => maskOf(mask).some((m) => String(code).startsWith(m));
const lastDay = (p) => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 0)).toISOString().slice(0, 10);
const sum = (list, f) => list.reduce((a, x) => a.plus(f(x)), D(0));

/* ═══ Розрахунок ═══ */
/** Розкласти суму за вагами до копійки; різниця округлення — на найбільшу частку */
function shareOut(total, weights, dp) {
	const all = sum(weights, (w) => w);
	const out = weights.map((w) => D(total).times(w).div(all, 12).round(dp));
	const rest = D(total).minus(sum(out, (x) => x));
	let max = 0;
	weights.forEach((w, i) => D(w).gt(weights[max]) && (max = i));
	out[max] = out[max].plus(rest);
	return out;
}
/** Поєднати джерела й отримувачів у проводки: щонайбільше n + m рядків, суми сходяться з обох боків */
function pair(sources, targets) {
	const out = [];
	const s = sources.map((x) => ({ ...x, left: D(x.amount) }));
	const t = targets.map((x) => ({ ...x, left: D(x.amount) }));
	let i = 0;
	let j = 0;
	while (i < s.length && j < t.length) {
		if (s[i].left.sign() <= 0) i++;
		else if (t[j].left.sign() <= 0) j++;
		else {
			const use = money.min(s[i].left, t[j].left);
			out.push({ source: s[i], target: t[j], amount: use });
			s[i].left = s[i].left.minus(use);
			t[j].left = t[j].left.minus(use);
		}
	}
	return out;
}

/**
 * rules — правила по черзі; balances — [{ code, dims: { department, project, … }, amount }] дебетове сальдо рахунків;
 * bases — Map(id правила → [{ department, project, weight }]); done — Set завершених проєктів.
 * → [{ rule, status, total, distributed, rest, base, lines: [{ dt, ct, amount, dt_dims, ct_dims }] }]
 */
function plan(rules, balances, { bases, done = new Set(), dp = 2 } = {}) {
	const rows = balances.map((b) => ({ ...b, amount: D(b.amount) }));
	const put = (code, dims, amount) => rows.push({ code, dims, amount });
	const result = [];
	for (const r of rules) {
		const src = rows.filter((b) => {
			if (b.amount.sign() <= 0 || !matches(r.source_accounts, b.code)) return false;
			if (r.only_unassigned && b.dims.project) return false;
			return !(r.kind === "close" && r.only_done && b.dims.project && !done.has(Number(b.dims.project)));
		});
		const total = sum(src, (x) => x.amount);
		const res = { rule: r, status: "ok", total, distributed: D(0), rest: D(0), base: D(0), lines: [] };
		result.push(res);
		if (total.isZero()) {
			res.status = "empty";
			continue;
		}
		let pairs;
		if (r.kind === "close") {
			pairs = src.map((s) => ({ source: s, target: { code: r.target_account, dims: { department: s.dims.department, project: s.dims.project } }, amount: s.amount }));
			res.distributed = total;
		} else {
			const base = (bases.get(r.id) || []).filter((x) => D(x.weight).sign() > 0);
			res.base = sum(base, (x) => x.weight);
			if (!base.length) {
				res.status = "no_base";
				continue;
			}
			const normal = r.behavior === "fixed" ? D(r.normal_base || 0) : D(0);
			// Постійні витрати: на об'єкти лягає частка фактичної бази від нормальної, решта — витрати періоду
			res.distributed = normal.sign() > 0 && res.base.lt(normal) ? total.times(res.base).div(normal, 12).round(dp) : total;
			res.rest = total.minus(res.distributed);
			const parts = shareOut(res.distributed, base.map((x) => x.weight), dp);
			const targets = base.map((x, i) => ({ code: r.target_account, dims: { department: x.department || null, project: x.project || null }, amount: parts[i] }));
			if (res.rest.sign() > 0) targets.push({ code: r.account_rest, dims: {}, amount: res.rest });
			pairs = pair(src, targets);
		}
		for (const p of pairs) {
			const dd = Object.fromEntries(Object.entries(p.target.dims).filter(([, v]) => v));
			const same = p.source.code === p.target.code && (p.source.dims.department || null) === (dd.department || null) && (p.source.dims.project || null) === (dd.project || null);
			if (!same) res.lines.push({ dt: p.target.code, ct: p.source.code, amount: p.amount.toString(), dt_dims: dd, ct_dims: p.source.dims });
		}
		for (const s of src) s.amount = D(0);
		for (const p of pairs) put(p.target.code, p.target.dims, p.amount);
	}
	return result;
}

/* ═══ Дані книги ═══ */
async function slotsOf(idChart) {
	const [rows] = await pool.query(`SELECT d.id_account, d.slot, t.code FROM ${T.ad} d JOIN ${T.dt} t ON t.id = d.id_type JOIN ${T.acc} a ON a.id = d.id_account WHERE a.id_chart = ?`, [Number(idChart)]);
	const m = new Map();
	for (const r of rows) (m.get(Number(r.id_account)) || m.set(Number(r.id_account), {}).get(Number(r.id_account)))[r.slot] = r.code;
	return m;
}
const dimsOf = (row, slots, prefix = "d") => Object.fromEntries(SLOTS.filter((s) => Number(row[`${prefix}${s}`]) && slots && slots[s]).map((s) => [slots[s], Number(row[`${prefix}${s}`])]));

/** Обороти рахунків за місяць (без власних розподілів) у розрізі підрозділу і проєкту */
async function turnover(l, period, mask, side, slots) {
	const col = side === "credit" ? "ct" : "dt";
	const [rows] = await pool.query(
		`SELECT e.account_${col} AS id_account, a.code, e.${col}1 AS d1, e.${col}2 AS d2, e.${col}3 AS d3, e.${col}4 AS d4, e.${col}5 AS d5, SUM(e.amount) AS amount
		   FROM ${T.e} e JOIN ${T.acc} a ON a.id = e.account_${col} JOIN ${T.j} j ON j.id = e.id_journal
		  WHERE e.id_ledger = ? AND e.date_op BETWEEN ? AND ? AND COALESCE(j.source_type, '') NOT IN (?) GROUP BY e.account_${col}, a.code, d1, d2, d3, d4, d5`,
		[l.id, `${period}-01`, lastDay(period), [SOURCE, "close_result", "close_year"]]
	);
	return rows.filter((r) => matches(mask, r.code)).map((r) => ({ code: r.code, dims: dimsOf(r, slots.get(Number(r.id_account))), amount: D(r.amount) }));
}
/** Згорнути за підрозділом і проєктом; без обох вимірів об'єкта немає — у базу не входить */
function byObject(rows) {
	const m = new Map();
	for (const r of rows) {
		const department = r.dims.department || null;
		const project = r.dims.project || null;
		if (!department && !project) continue;
		const k = `${department || 0}:${project || 0}`;
		const x = m.get(k) || { department, project, weight: D(0) };
		x.weight = x.weight.plus(r.amount);
		m.set(k, x);
	}
	return [...m.values()];
}

async function basesOf(rules, l, period, slots) {
	const out = new Map();
	for (const r of rules) {
		if (r.kind !== "distribute") continue;
		if (r.base === "shares") out.set(r.id, r.shares.map((s) => ({ department: s.department || null, project: s.project || null, weight: D(s.share) })));
		else if (r.base === "time") {
			const [rows] = await pool.query(`SELECT id_project AS project, SUM(minutes) AS m FROM ${T.tt} WHERE id_project IS NOT NULL AND status = 'approved' AND work_date BETWEEN ? AND ? GROUP BY id_project`, [`${period}-01`, lastDay(period)]);
			out.set(r.id, rows.map((x) => ({ department: null, project: Number(x.project), weight: D(x.m).div(60, 4) })));
		} else out.set(r.id, byObject(await turnover(l, period, r.base_accounts, r.base_side, slots)));
	}
	return out;
}

async function activeRules(idOrg, period) {
	const [rows] = await pool.query(`SELECT * FROM ${T.r} WHERE id_organization = ? AND active = 1 AND (period_from IS NULL OR period_from <= ?) AND (period_to IS NULL OR period_to >= ?) ORDER BY sort_order, id`, [Number(idOrg), period, period]);
	return rows.map(ruleRow);
}
/** Розрахунок місяця без проведення */
async function calculate(l, period) {
	const rules = await activeRules(l.id_organization, period);
	if (!rules.length) return { rules: [], result: [] };
	const slots = await slotsOf(l.id_chart);
	const [rows] = await pool.query(
		`SELECT b.id_account, a.code, b.d1, b.d2, b.d3, b.d4, b.d5, SUM(b.dt_amount - b.ct_amount) AS amount FROM ${T.b} b JOIN ${T.acc} a ON a.id = b.id_account WHERE b.id_ledger = ? AND b.period <= ? AND a.type IN ('asset', 'expense') GROUP BY b.id_account, a.code, b.d1, b.d2, b.d3, b.d4, b.d5`,
		[l.id, `${period}-01`]
	);
	const masks = rules.map((r) => r.source_accounts).join(",");
	const balances = rows.filter((r) => matches(masks, r.code)).map((r) => ({ code: r.code, dims: dimsOf(r, slots.get(Number(r.id_account))), amount: r.amount }));
	const [done] = await pool.query(`SELECT id FROM ${T.pr} WHERE status IN ('done', 'canceled')`);
	return { rules, result: plan(rules, balances, { bases: await basesOf(rules, l, period, slots), done: new Set(done.map((x) => Number(x.id))), dp: money.decimalsOf(l.currency) }) };
}

/** Крок закриття місяця */
async function closeStep(req, l, period, { postChunks, reverse }) {
	const prefix = `close:costs:${l.id}:${period}`;
	await reverse(prefix);
	const { rules, result } = await calculate(l, period);
	if (!rules.length) return { status: "skipped", message: "closing.msg.costs_none" };
	for (const r of result)
		if (r.lines.length) await postChunks({ source_type: SOURCE, source_id: Number(period.replace("-", "")), base: `${prefix}:${r.rule.id}`, op_type: SOURCE, description: `${r.rule.name} · ${period}` }, r.lines);
	const bad = result.filter((r) => r.status === "no_base");
	const amount = sum(result, (r) => (r.status === "ok" ? r.total : 0)).toString();
	if (bad.length) return { status: "warn", message: "closing.msg.costs_no_base", vars: { rules: bad.map((r) => r.rule.name).join(", "), amount } };
	return { status: "ok", message: "closing.msg.costs_done", vars: { n: result.filter((r) => r.lines.length).length, amount } };
}

/* ═══ Правила ═══ */
function ruleRow(r) {
	return {
		id: Number(r.id), id_organization: Number(r.id_organization), name: r.name, kind: r.kind, source_accounts: r.source_accounts, target_account: r.target_account, base: r.base, base_accounts: r.base_accounts || "", base_side: r.base_side || "debit",
		shares: parse(r.shares, []), behavior: r.behavior, normal_base: r.normal_base == null ? "" : String(r.normal_base), account_rest: r.account_rest || "", only_done: !!r.only_done, only_unassigned: !!r.only_unassigned,
		period_from: r.period_from || "", period_to: r.period_to || "", sort_order: Number(r.sort_order), active: !!r.active,
	};
}
function assertOrg(req, id) {
	const a = req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
	if (a && !a.includes(Number(id))) throw httpErr(403, "closing.e.forbidden");
}
async function ledgerOf(idOrg) {
	const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id_organization = ? AND is_primary = 1 AND active = 1`, [Number(idOrg)]);
	if (!l || !l.id_chart) throw httpErr(409, "closing.e.no_chart");
	return l;
}
async function list(req, idOrg) {
	assertOrg(req, idOrg);
	const [rows] = await pool.query(`SELECT * FROM ${T.r} WHERE id_organization = ? ORDER BY sort_order, id`, [Number(idOrg)]);
	return { rows: rows.map(ruleRow), templates: (await templatesFor(idOrg)).length };
}

async function save(req, b) {
	assertOrg(req, b.id_organization);
	const l = await ledgerOf(b.id_organization);
	const [accs] = await pool.query(`SELECT a.code, a.type, (SELECT COUNT(*) FROM ${T.acc} c WHERE c.id_parent = a.id) AS n FROM ${T.acc} a WHERE a.id_chart = ?`, [l.id_chart]);
	const byCode = new Map(accs.map((a) => [String(a.code), a]));
	const name = String(b.name || "").trim().slice(0, 191);
	if (!name) throw httpErr(400, "costs.e.name");
	if (!KINDS.includes(b.kind)) throw httpErr(400, "costs.e.kind");
	const mask = (v) => {
		const list = maskOf(v);
		const bad = list.find((m) => ![...byCode.keys()].some((c) => c.startsWith(m)));
		if (!list.length || bad) throw httpErr(400, "costs.e.account", { code: bad || "" });
		return list.join(",");
	};
	const leaf = (v) => {
		const c = String(v || "").trim();
		const a = byCode.get(c);
		if (!a || Number(a.n) || a.type === "off_balance") throw httpErr(400, "costs.e.account", { code: c });
		return c;
	};
	const v = { id_organization: Number(b.id_organization), name, kind: b.kind, source_accounts: mask(b.source_accounts), target_account: leaf(b.target_account), base: "turnover", base_accounts: null, base_side: "debit", shares: null, behavior: "variable", normal_base: null, account_rest: null, only_done: 0, only_unassigned: b.only_unassigned ? 1 : 0 };
	if (b.kind === "close") {
		v.only_done = b.only_done ? 1 : 0;
		if (matches(v.source_accounts, v.target_account)) throw httpErr(400, "costs.e.same");
	} else {
		if (!BASES.includes(b.base)) throw httpErr(400, "costs.e.base");
		v.base = b.base;
		if (b.base === "turnover") ((v.base_accounts = mask(b.base_accounts)), (v.base_side = b.base_side === "credit" ? "credit" : "debit"));
		if (b.base === "shares") {
			const shares = (Array.isArray(b.shares) ? b.shares : []).map((s) => ({ department: Number(s.department) || null, project: Number(s.project) || null, share: String(s.share == null ? "" : s.share).replace(",", ".").trim() }));
			if (!shares.length || shares.some((s) => (!s.department && !s.project) || !money.isNumeric(s.share) || D(s.share).sign() <= 0)) throw httpErr(400, "costs.e.shares");
			v.shares = JSON.stringify(shares);
		}
		// Розподіл у межах того самого рахунку — лише для сум без проєкту, інакше він щомісяця рухав би вже розподілене
		if (matches(v.source_accounts, v.target_account) && !v.only_unassigned) throw httpErr(400, "costs.e.same");
		if (b.behavior === "fixed") {
			const n = String(b.normal_base == null ? "" : b.normal_base).replace(",", ".").trim();
			if (!money.isNumeric(n) || D(n).sign() <= 0) throw httpErr(400, "costs.e.normal");
			Object.assign(v, { behavior: "fixed", normal_base: n, account_rest: leaf(b.account_rest) });
		}
	}
	for (const k of ["period_from", "period_to"]) {
		if (b[k] && !isPeriod(b[k])) throw httpErr(400, "closing.e.period");
		v[k] = b[k] || null;
	}
	v.sort_order = parseInt(b.sort_order, 10) || 0;
	v.active = b.active === false ? 0 : 1;
	if (b.id) {
		const [r] = await pool.query(`UPDATE ${T.r} SET ?, date_edit = NOW() WHERE id = ? AND id_organization = ?`, [v, Number(b.id), v.id_organization]);
		if (!r.affectedRows) throw httpErr(404, "closing.e.not_found");
		return { id: Number(b.id) };
	}
	const [r] = await pool.query(`INSERT INTO ${T.r} SET ?, date_add = NOW(), date_edit = NOW()`, [v]);
	return { id: Number(r.insertId) };
}
async function remove(req, id) {
	const [[r]] = await pool.query(`SELECT id_organization FROM ${T.r} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "closing.e.not_found");
	assertOrg(req, r.id_organization);
	await pool.query(`DELETE FROM ${T.r} WHERE id = ?`, [Number(id)]);
	return {};
}

/* ─── Типові правила плану рахунків (пакети країн) ─── */
const TEMPLATES = new Map();
/** list: [{ names: { en, uk… }, kind, source_accounts, target_account, … }] */
const registerTemplates = (chartCode, list) => TEMPLATES.set(chartCode, list || []);
async function templatesFor(idOrg) {
	const [[c]] = await pool.query(`SELECT c.code FROM ${T.led} l JOIN ${T.ch} c ON c.id = l.id_chart WHERE l.id_organization = ? AND l.is_primary = 1`, [Number(idOrg)]);
	return (c && TEMPLATES.get(c.code)) || [];
}
async function installTemplates(req, idOrg, lang) {
	const have = new Set((await list(req, idOrg)).rows.map((r) => `${r.kind}:${r.source_accounts}:${r.target_account}`));
	let added = 0;
	for (const [i, t] of (await templatesFor(idOrg)).entries()) {
		if (have.has(`${t.kind}:${t.source_accounts}:${t.target_account}`)) continue;
		await save(req, { ...t, name: t.names[lang] || t.names.en, id_organization: idOrg, sort_order: (i + 1) * 10 });
		added++;
	}
	return { added };
}

/* ═══ Перегляд розрахунку й собівартість об'єктів ═══ */
async function names() {
	const [d] = await pool.query(`SELECT id, name FROM ${T.dep}`);
	const [p] = await pool.query(`SELECT id, code, name FROM ${T.pr}`);
	return { department: new Map(d.map((x) => [Number(x.id), x.name])), project: new Map(p.map((x) => [Number(x.id), `${x.code} · ${x.name}`])) };
}
const label = (n, dims) => ["department", "project"].map((k) => dims[k] && (n[k].get(Number(dims[k])) || `#${dims[k]}`)).filter(Boolean).join(" / ");

async function preview(req, idOrg, period) {
	assertOrg(req, idOrg);
	if (!isPeriod(period)) throw httpErr(400, "closing.e.period");
	const l = await ledgerOf(idOrg);
	const [[posted]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.j} WHERE id_ledger = ? AND source_ref LIKE ? AND status = 'posted' AND reversal_of IS NULL AND reversed_by IS NULL`, [l.id, `close:costs:${l.id}:${period}:%`]);
	const n = await names();
	const show = (r) => ({ name: r.rule.name, status: r.status, total: r.total.toString(), distributed: r.distributed.toString(), rest: r.rest.toString(), base: r.base.toString(), lines: r.lines.map((x) => ({ dt: x.dt, ct: x.ct, amount: x.amount, to: label(n, x.dt_dims), from: label(n, x.ct_dims) })) });
	// Місяць уже розподілено — показати проведене, а не порожній залишок джерел
	if (Number(posted.n)) return { posted: true, rows: await postedRows(l, period, n), currency: l.currency };
	return { posted: false, rows: (await calculate(l, period)).result.map(show), currency: l.currency };
}
async function postedRows(l, period, n) {
	const slots = await slotsOf(l.id_chart);
	const [rows] = await pool.query(
		`SELECT j.description, e.*, d.code AS dt_code, c.code AS ct_code FROM ${T.e} e JOIN ${T.j} j ON j.id = e.id_journal JOIN ${T.acc} d ON d.id = e.account_dt JOIN ${T.acc} c ON c.id = e.account_ct
		  WHERE j.id_ledger = ? AND j.source_ref LIKE ? AND j.status = 'posted' AND j.reversal_of IS NULL AND j.reversed_by IS NULL ORDER BY j.id, e.line_no`,
		[l.id, `close:costs:${l.id}:${period}:%`]
	);
	const by = new Map();
	for (const r of rows) {
		const x = by.get(r.description) || by.set(r.description, { name: r.description, status: "ok", total: D(0), rest: "0", base: "0", lines: [] }).get(r.description);
		x.total = x.total.plus(r.amount);
		x.lines.push({ dt: r.dt_code, ct: r.ct_code, amount: String(r.amount), to: label(n, dimsOf(r, slots.get(Number(r.account_dt)), "dt")), from: label(n, dimsOf(r, slots.get(Number(r.account_ct)), "ct")) });
	}
	return [...by.values()].map((x) => ({ ...x, total: x.total.toString(), distributed: x.total.toString() }));
}

/**
 * Собівартість проєктів і підрозділів за рахунком незавершеного виробництва (accounts — маска): залишок на початок, прямі витрати,
 * розподілені витрати, списано на собівартість, залишок на кінець.
 */
async function objects(req, { id_organization, from, to, accounts }) {
	assertOrg(req, id_organization);
	if (!isPeriod(from) || !isPeriod(to) || to < from) throw httpErr(400, "closing.e.period");
	const l = await ledgerOf(id_organization);
	const slots = await slotsOf(l.id_chart);
	const mask = maskOf(accounts).join(",");
	if (!mask) throw httpErr(400, "costs.e.account", { code: "" });
	const m = new Map();
	const at = (dims) => {
		const k = `${dims.department || 0}:${dims.project || 0}`;
		return m.get(k) || m.set(k, { dims, open: D(0), direct: D(0), allocated: D(0), out: D(0) }).get(k);
	};
	const [open] = await pool.query(`SELECT b.id_account, a.code, b.d1, b.d2, b.d3, b.d4, b.d5, SUM(b.dt_amount - b.ct_amount) AS v FROM ${T.b} b JOIN ${T.acc} a ON a.id = b.id_account WHERE b.id_ledger = ? AND b.period < ? GROUP BY b.id_account, a.code, b.d1, b.d2, b.d3, b.d4, b.d5`, [l.id, `${from}-01`]);
	for (const r of open) if (matches(mask, r.code)) ((x) => (x.open = x.open.plus(r.v)))(at(dimsOf(r, slots.get(Number(r.id_account)))));
	for (const side of ["dt", "ct"]) {
		const [rows] = await pool.query(
			`SELECT e.account_${side} AS id_account, a.code, e.${side}1 AS d1, e.${side}2 AS d2, e.${side}3 AS d3, e.${side}4 AS d4, e.${side}5 AS d5, COALESCE(j.source_type, '') = ? AS alloc, SUM(e.amount) AS v FROM ${T.e} e JOIN ${T.acc} a ON a.id = e.account_${side} JOIN ${T.j} j ON j.id = e.id_journal
			  WHERE e.id_ledger = ? AND e.date_op BETWEEN ? AND ? GROUP BY e.account_${side}, a.code, d1, d2, d3, d4, d5, alloc`,
			[SOURCE, l.id, `${from}-01`, lastDay(to)]
		);
		for (const r of rows) {
			if (!matches(mask, r.code)) continue;
			const x = at(dimsOf(r, slots.get(Number(r.id_account))));
			const k = side === "ct" ? "out" : Number(r.alloc) ? "allocated" : "direct";
			x[k] = x[k].plus(r.v);
		}
	}
	const n = await names();
	const rows = [...m.values()].filter((x) => [x.open, x.direct, x.allocated, x.out].some((v) => !v.isZero()));
	const out = rows.map((x) => ({ name: label(n, x.dims), open: x.open.toString(), direct: x.direct.toString(), allocated: x.allocated.toString(), out: x.out.toString(), close: x.open.plus(x.direct).plus(x.allocated).minus(x.out).toString() }));
	return { currency: l.currency, rows: out.sort((a, b) => a.name.localeCompare(b.name)) };
}

/* ═══ План / факт витрат ═══ */
async function planFact(req, { id_organization, from, to }) {
	assertOrg(req, id_organization);
	if (!isPeriod(from) || !isPeriod(to) || to < from) throw httpErr(400, "closing.e.period");
	const l = await ledgerOf(id_organization);
	const slots = await slotsOf(l.id_chart);
	const [plans] = await pool.query(`SELECT account, id_department, id_project, SUM(amount) AS v FROM ${T.pl} WHERE id_organization = ? AND period BETWEEN ? AND ? GROUP BY account, id_department, id_project`, [Number(id_organization), from, to]);
	const m = new Map();
	const at = (account, department, project) => {
		const k = `${account}:${department || 0}:${project || 0}`;
		return m.get(k) || m.set(k, { account, dims: { department, project }, plan: D(0), fact: D(0) }).get(k);
	};
	for (const p of plans) at(p.account, Number(p.id_department) || null, Number(p.id_project) || null).plan = D(p.v);
	const planned = [...new Set(plans.map((p) => String(p.account)))];
	// Факт — первинні витрати: без розподілів і закриття. Рядок факту відноситься до плану з найточнішими вимірами
	const [rows] = await pool.query(
		`SELECT e.account_dt AS id_account, a.code, a.type, e.dt1 AS d1, e.dt2 AS d2, e.dt3 AS d3, e.dt4 AS d4, e.dt5 AS d5, SUM(e.amount) AS v FROM ${T.e} e JOIN ${T.acc} a ON a.id = e.account_dt JOIN ${T.j} j ON j.id = e.id_journal
		  WHERE e.id_ledger = ? AND e.date_op BETWEEN ? AND ? AND COALESCE(j.source_type, '') NOT IN (?) GROUP BY e.account_dt, a.code, a.type, d1, d2, d3, d4, d5`,
		[l.id, `${from}-01`, lastDay(to), [SOURCE, "close_result", "close_year"]]
	);
	for (const r of rows) {
		if (r.type !== "expense" && !planned.includes(String(r.code))) continue;
		const d = dimsOf(r, slots.get(Number(r.id_account)));
		const dep = d.department || null;
		const pr = d.project || null;
		const hit = [[dep, pr], [null, pr], [dep, null], [null, null]].map(([a, b]) => m.get(`${r.code}:${a || 0}:${b || 0}`)).find((x) => x && x.plan.sign());
		const x = hit || at(String(r.code), dep, pr);
		x.fact = x.fact.plus(r.v);
	}
	const n = await names();
	const [acc] = await pool.query(`SELECT code, name FROM ${T.acc} WHERE id_chart = ?`, [l.id_chart]);
	const nm = new Map(acc.map((a) => [String(a.code), a.name]));
	const out = [...m.values()].filter((x) => !x.plan.isZero() || !x.fact.isZero()).sort((a, b) => a.account.localeCompare(b.account));
	return {
		currency: l.currency,
		rows: out.map((x) => ({ account: x.account, name: nm.get(x.account) || "", object: label(n, x.dims), plan: x.plan.toString(), fact: x.fact.toString(), diff: x.fact.minus(x.plan).toString(), percent: x.plan.isZero() ? null : x.fact.times(100).div(x.plan, 1).toString() })),
	};
}
async function plans(req, idOrg, period) {
	assertOrg(req, idOrg);
	const [rows] = await pool.query(`SELECT account, id_department, id_project, amount FROM ${T.pl} WHERE id_organization = ? AND period = ? ORDER BY account, id`, [Number(idOrg), period]);
	return { rows: rows.map((r) => ({ account: r.account, department: Number(r.id_department) || null, project: Number(r.id_project) || null, amount: String(r.amount) })) };
}
/** План місяця цілком; copy_to — записати той самий план і в наступні місяці включно з цим */
async function savePlans(req, b) {
	assertOrg(req, b.id_organization);
	if (!isPeriod(b.period) || (b.copy_to && (!isPeriod(b.copy_to) || b.copy_to < b.period))) throw httpErr(400, "closing.e.period");
	const l = await ledgerOf(b.id_organization);
	const [accs] = await pool.query(`SELECT code FROM ${T.acc} WHERE id_chart = ? AND type IN ('expense', 'asset')`, [l.id_chart]);
	const codes = new Set(accs.map((a) => String(a.code)));
	const seen = new Set();
	const rows = (b.rows || []).map((r) => {
		const account = String(r.account || "").trim();
		if (!codes.has(account)) throw httpErr(400, "costs.e.account", { code: account });
		const s = String(r.amount == null ? "" : r.amount).replace(",", ".").trim();
		if (!money.isNumeric(s) || D(s).sign() < 0) throw httpErr(400, "costs.e.amount");
		const k = `${account}:${Number(r.department) || 0}:${Number(r.project) || 0}`;
		if (seen.has(k)) throw httpErr(400, "costs.e.plan_duplicate", { code: account });
		seen.add(k);
		return [account, Number(r.department) || null, Number(r.project) || null, D(s).round(4).toString()];
	});
	const periods = [b.period];
	while (b.copy_to && periods[periods.length - 1] < b.copy_to) {
		if (periods.length >= 24) throw httpErr(400, "closing.e.period");
		const [y, m] = periods[periods.length - 1].split("-").map(Number);
		periods.push(m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`);
	}
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(`DELETE FROM ${T.pl} WHERE id_organization = ? AND period IN (?)`, [Number(b.id_organization), periods]);
		if (rows.length) await conn.query(`INSERT INTO ${T.pl} (id_organization, period, account, id_department, id_project, amount) VALUES ?`, [periods.flatMap((p) => rows.map((r) => [Number(b.id_organization), p, ...r]))]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	return { months: periods.length };
}

module.exports = { KINDS, BASES, plan, shareOut, pair, calculate, closeStep, list, save, remove, registerTemplates, installTemplates, preview, objects, planFact, plans, savePlans };
