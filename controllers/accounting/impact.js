"use strict";

/**
 * Документи "заднім числом": що залежить від змін обліку на дату і як це виправити.
 *
 *   dependents(idOrg, date) — залежні дані після дати: виконані кроки закриття місяців, закриті / частково закриті періоди,
 *     дані модулів (registerDependency — наприклад, сформовані податкові звіти пакета країни), кількість пізніших операцій
 *     і товарів, що чекають переоцінки.
 *   note(idOrg, date, source) — проведення з минулого, від якого щось залежить, фіксується в <prefix>accounting_backdated
 *     (один рядок на організацію і місяць, поки він відкритий). Документи без залежностей не фіксуються.
 *   list / resolve — перелік для сторінки "Правила проведення" і дія: перепровести від початку місяця до сьогодні або прибрати.
 *
 * Модулі: impact.registerDependency("ua_reports", async (idOrg, date) => [{ kind, name (ключ локалі), vars, period, url }]).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const T = {
	bd: `\`${P}accounting_backdated\``,
	j: `\`${P}accounting_journal\``,
	per: `\`${P}accounting_periods\``,
	org: `\`${P}organizations\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const today = () => new Date().toISOString().slice(0, 10);
const monthOf = (d) => d.slice(0, 7);
/** Операції кроків закриття — залежать від усіх проведень місяця */
const CLOSING = ["fx_revaluation", "reserve_doubtful", "tax_accrual", "close_result", "close_year"];
const MAX_SOURCES = 50;

const DEPS = new Map();
function registerDependency(code, fn) {
	if (typeof fn !== "function") throw new Error("Bad dependency " + code);
	DEPS.set(code, fn);
}

const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "rules.e.forbidden");
}

/** Те, що треба виконати повторно: кроки закриття, закриті періоди, дані модулів */
async function blockers(idOrg, date) {
	const out = [];
	const [cl] = await pool.query(
		`SELECT DATE_FORMAT(date_op, '%Y-%m') AS period, GROUP_CONCAT(DISTINCT source_type ORDER BY source_type) AS ops FROM ${T.j}
		  WHERE id_organization = ? AND status = 'posted' AND reversal_of IS NULL AND source_type IN (?) AND date_op >= ? GROUP BY period ORDER BY period`,
		[Number(idOrg), CLOSING, date]
	);
	for (const r of cl) out.push({ kind: "closing", period: r.period, ops: String(r.ops || "").split(","), url: "/finance/closing/" });
	const [per] = await pool.query(`SELECT date_start, status FROM ${T.per} WHERE id_organization = ? AND date_end >= ? AND status <> 'open' ORDER BY date_start`, [Number(idOrg), date]);
	for (const r of per) out.push({ kind: "period", period: monthOf(ymd(r.date_start)), status: r.status, url: "/finance/periods/" });
	for (const [code, fn] of DEPS) {
		try {
			for (const x of (await fn(Number(idOrg), date)) || []) out.push({ kind: "module", source: code, ...x });
		} catch (e) {
			logging.error("[impact]", code, e);
		}
	}
	return out;
}

async function dependents(req, idOrg, date) {
	assertOrg(req, idOrg);
	if (!isDate(date)) throw httpErr(400, "rules.e.dates");
	const [[n]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.j} WHERE id_organization = ? AND status = 'posted' AND date_op > ?`, [Number(idOrg), date]);
	const inv = await require("./inventory").queueInfo().catch(() => null);
	return { date, blockers: await blockers(idOrg, date), later: Number(n.n), revaluation: inv ? Number(inv.pending) || 0 : 0 };
}

/* ═══ Фіксація ═══ */
/** Чи є залежності в місяця: кеш на хвилину — масове проведення не повторює запити */
const cache = new Map();
async function hasBlockers(idOrg, date) {
	const key = `${idOrg}:${date}`;
	const hit = cache.get(key);
	if (hit && hit.at > Date.now() - 60000) return hit.v;
	const v = (await blockers(idOrg, date)).length > 0;
	if (cache.size > 500) cache.clear();
	cache.set(key, { v, at: Date.now() });
	return v;
}
async function note(idOrg, date, sourceType, sourceId) {
	if (!isDate(date) || CLOSING.includes(sourceType) || !(await hasBlockers(idOrg, date))) return false;
	const period = monthOf(date);
	const src = `${sourceType}:${sourceId}`;
	const [[cur]] = await pool.query(`SELECT * FROM ${T.bd} WHERE id_organization = ? AND period = ? AND status = 'open' LIMIT 1`, [Number(idOrg), period]);
	if (!cur) {
		await pool.query(`INSERT INTO ${T.bd} (id_organization, period, date_min, docs, sources, status, date_add, date_edit) VALUES (?, ?, ?, 1, ?, 'open', NOW(), NOW())`, [Number(idOrg), period, date, JSON.stringify([src])]);
		return true;
	}
	const list = typeof cur.sources === "string" ? JSON.parse(cur.sources || "[]") : cur.sources || [];
	if (list.includes(src)) {
		await pool.query(`UPDATE ${T.bd} SET date_min = LEAST(date_min, ?), date_edit = NOW() WHERE id = ?`, [date, cur.id]);
		return true;
	}
	if (list.length < MAX_SOURCES) list.push(src);
	await pool.query(`UPDATE ${T.bd} SET date_min = LEAST(date_min, ?), docs = docs + 1, sources = ?, date_edit = NOW() WHERE id = ?`, [date, JSON.stringify(list), cur.id]);
	return true;
}

/* ═══ Перелік і дії ═══ */
async function list(req) {
	const a = allowedOf(req);
	if (a && !a.length) return { rows: [] };
	const [rows] = await pool.query(`SELECT b.*, o.name_short AS organization FROM ${T.bd} b JOIN ${T.org} o ON o.id = b.id_organization WHERE b.status = 'open'${a ? " AND b.id_organization IN (?)" : ""} ORDER BY b.period, b.id`, a ? [a] : []);
	const out = [];
	for (const r of rows)
		out.push({
			id: Number(r.id),
			id_organization: Number(r.id_organization),
			organization: r.organization,
			period: r.period,
			date_min: ymd(r.date_min),
			docs: Number(r.docs),
			sources: typeof r.sources === "string" ? JSON.parse(r.sources || "[]") : r.sources || [],
			date_edit: r.date_edit,
			blockers: await blockers(r.id_organization, ymd(r.date_min)),
		});
	return { rows: out };
}
/** action: repost — перепровести всі документи від початку місяця до сьогодні; dismiss — прибрати без дії */
async function resolve(req, id, action) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.bd} WHERE id = ? AND status = 'open'`, [Number(id)]);
	if (!r) throw httpErr(404, "rules.e.not_found");
	assertOrg(req, r.id_organization);
	if (!["repost", "dismiss"].includes(action)) throw httpErr(400, "rules.e.action");
	let job = null;
	if (action === "repost") job = await require("./posting").startRepost(req, { id_organization: Number(r.id_organization), from: `${r.period}-01`, to: today() });
	await pool.query(`UPDATE ${T.bd} SET status = ?, id_repost = ?, id_user = ?, date_edit = NOW() WHERE id = ?`, [action === "repost" ? "reposted" : "dismissed", job ? job.id : null, req.user ? Number(req.user.userId || req.user.id) || null : null, r.id]);
	return { id: Number(r.id), id_repost: job ? job.id : null };
}

module.exports = { registerDependency, blockers, dependents, note, list, resolve };
