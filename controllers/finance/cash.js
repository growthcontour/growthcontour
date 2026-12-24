"use strict";

/**
 * Ліміт залишку каси. Ліміт задають у рахунку грошей типу "каса" (money_accounts.cash_limit).
 *   Залишок на кінець дня понад ліміт або від'ємний — у списку перевищень (Фінанси → Рахунки грошей → Ліміт каси)
 *   і в щоденному сповіщенні відповідальному за касу (без нього — групам із правом змінювати операції з грошима).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const scope = require("../authorization/access-scope");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { acc: `\`${P}money_accounts\``, ops: `\`${P}money_operations\``, org: `\`${P}organizations\`` };
const { D } = money;
const DAY = 86400000;
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
const ymd = (d) => (d ? (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString() : String(d)).slice(0, 10) : null);
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);

/**
 * Дні з порушенням: opening — залишок на початок, moves — [{ date, net }], limit — null, якщо не задано.
 * День без руху повторює попередній залишок: перевищення, що триває, видно за кожен день.
 */
function violations(opening, moves, limit, from, to) {
	const by = new Map(moves.map((m) => [m.date, D(m.net)]));
	let bal = D(opening || 0);
	const out = [];
	for (let d = from; d <= to; d = addDays(d, 1)) {
		if (by.has(d)) bal = bal.plus(by.get(d));
		if (bal.sign() < 0) out.push({ date: d, balance: bal.toString(), over: bal.toString(), kind: "negative" });
		else if (limit != null && bal.gt(limit)) out.push({ date: d, balance: bal.toString(), over: bal.minus(limit).toString(), kind: "over" });
	}
	return out;
}

async function check(accounts, from, to) {
	const out = [];
	for (const a of accounts) {
		const start = a.opening_date && ymd(a.opening_date) > from ? ymd(a.opening_date) : from;
		if (start > to) continue;
		const opening = (await require("./money").balances([Number(a.id)], addDays(start, -1))).get(Number(a.id));
		const [moves] = await pool.query(
			`SELECT d AS date, SUM(n) AS net FROM (
			   SELECT DATE_FORMAT(op_date, '%Y-%m-%d') AS d, IF(type = 'receipt', amount, -amount) AS n FROM ${T.ops} WHERE id_account = ? AND status = 'posted' AND op_date >= ? AND op_date < DATE_ADD(?, INTERVAL 1 DAY)
			   UNION ALL SELECT DATE_FORMAT(op_date, '%Y-%m-%d'), amount_to FROM ${T.ops} WHERE id_account_to = ? AND type = 'transfer' AND status = 'posted' AND op_date >= ? AND op_date < DATE_ADD(?, INTERVAL 1 DAY)) x GROUP BY d`,
			[a.id, start, to, a.id, start, to]
		);
		const dp = money.decimalsOf(a.currency);
		for (const v of violations(opening, moves, a.cash_limit, start, to)) out.push({ ...v, id_account: Number(a.id), account: a.name, organization: a.organization, id_user: a.id_user, currency: a.currency, limit: a.cash_limit == null ? null : D(a.cash_limit).toFixed(dp), balance: D(v.balance).toFixed(dp), over: D(v.over).toFixed(dp) });
	}
	return out;
}

/** Перевищення за період (до року); f { from, to } */
async function excess(req, f = {}) {
	await require("./money").ready();
	const to = isDate(f.to) ? f.to : ymd(new Date());
	const from = isDate(f.from) ? f.from : addDays(to, -30);
	if (from > to || Date.parse(to) - Date.parse(from) > 366 * DAY) throw httpErr(400, "finance.e.period");
	const orgs = req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
	if (orgs && !orgs.length) return { from, to, rows: [] };
	const ac = scope.clause(req, "accounts", "a.id");
	const [accounts] = await pool.query(`SELECT a.*, o.name_short AS organization FROM ${T.acc} a JOIN ${T.org} o ON o.id = a.id_organization WHERE a.type = 'cash' AND a.active = 1${orgs ? " AND a.id_organization IN (?)" : ""}${ac.sql} ORDER BY a.name`, [...(orgs ? [orgs] : []), ...ac.params]);
	const rows = await check(accounts, from, to);
	return { from, to, rows: rows.sort((a, b) => b.date.localeCompare(a.date) || a.account.localeCompare(b.account)) };
}

/** Щодня: каси, де вчора на кінець дня залишок перевищив ліміт або став від'ємним */
async function daily() {
	await require("./money").ready();
	const day = addDays(ymd(new Date()), -1);
	const [accounts] = await pool.query(`SELECT a.*, o.name_short AS organization FROM ${T.acc} a JOIN ${T.org} o ON o.id = a.id_organization WHERE a.type = 'cash' AND a.active = 1`);
	const rows = await check(accounts, day, day);
	if (!rows.length) return { found: 0 };
	const [groups] = await pool.query(`SELECT gp.id_group FROM \`${P}users_groups_permissions\` gp JOIN \`${P}users_permissions_pages\` pg ON pg.id = gp.id_page WHERE pg.slug = 'finance.money' AND gp.can_edit = 1`);
	const t = (k, v) => require("../../config/i18n/i18n").__({ phrase: k, locale: process.env.APP_LOCALE || "uk" }, v);
	for (const r of rows) {
		const to = r.id_user ? [{ user: Number(r.id_user) }] : groups.map((g) => ({ group: Number(g.id_group) }));
		for (const audience of to)
			await require("../notifications").notify({
				type: "finance", channels: ["inapp", "webpush"], audience, key: `cash_limit_${r.id_account}_${day}_${Object.values(audience)[0]}`, priority: 5,
				payload: { title: t(`finance.cash.n_${r.kind}`, { account: r.account }), message: t("finance.cash.n_text", { date: day, balance: `${r.balance} ${r.currency}`, limit: r.limit === null ? "—" : `${r.limit} ${r.currency}` }), url: "/finance/accounts/#cash", date: new Date().toISOString() },
			});
	}
	return { found: rows.length };
}

module.exports = { violations, excess, daily };
