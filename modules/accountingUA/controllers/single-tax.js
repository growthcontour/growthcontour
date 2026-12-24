"use strict";

/**
 * Контроль умов єдиного податку (ст. 291 ПКУ): заборонені види діяльності, вимоги груп до працівників, діяльності й
 * покупців, підакцизні товари, негрошові розрахунки, використання ліміту доходу. Переліки — data/single-tax-rules.json.
 * Результат — факти для людини: заборона стосується діяльності, а не самого коду, тому частково заборонені коди — "перевірте".
 */
const RULES = require("../data/single-tax-rules.json");
const { pool, P, T, today } = require("./db");
const fop = require("./fop");
const income = require("./income");

const clean = (c) => String(c || "").replace(/[^\d.]/g, "");
const hit = (code, list) => list.some((x) => code === x || code.startsWith(x + "."));

/**
 * Перевірка кодів діяльності: → { forbidden, partial, group, unusual }. Перехідний період класифікаторів: з 2027 року діють
 * обидва переліки; код, що є в обох, має м'якший рівень (той самий код у КВЕД-2010 і NACE 2.1 може означати різне).
 */
function activities(codes, group, date) {
	const lists = RULES.activities.filter((a) => !a.from || a.from <= date);
	const out = { forbidden: [], partial: [], group: [], unusual: [] };
	const g = RULES.groups[String(group)] || {};
	for (const raw of codes) {
		const c = clean(raw);
		if (!c) continue;
		if (g.forbidden && hit(c, g.forbidden)) {
			out.group.push(c);
			continue;
		}
		const levels = lists.map((l) => (hit(c, l.partial) ? 1 : hit(c, l.forbidden) && !(RULES.since[c] && RULES.since[c] > date) ? 2 : 0)).filter(Boolean);
		if (levels.length) out[Math.min(...levels) === 2 ? "forbidden" : "partial"].push(c);
		else if (g.allowed_prefixes && !g.allowed_prefixes.some((x) => c.startsWith(x))) out.unusual.push(c);
	}
	return out;
}
/** Перевищення кількості працівників групи або null */
function staff(employees, group) {
	const g = RULES.groups[String(group)] || {};
	return g.employees !== undefined && employees !== null && employees > g.employees ? { n: employees, max: g.employees } : null;
}

/** Перевірки організації за рік: [{ code, level, vars, link }] */
async function check(org, year) {
	const now = today();
	const date = now.slice(0, 4) === String(year) ? now : `${year}-12-31`;
	const profile = await fop.profileAt(org.id, date);
	const group = profile ? income.GROUP[profile.regime] || 0 : 0;
	if (!group || group === 4) return [];
	const out = [];
	const push = (code, level, vars = {}, link = "/modules/accountingUA/taxes/") => out.push({ code, level, vars, link });
	const range = [`${year}-01-01`, `${year}-12-31`];

	const [acts] = await pool.query(`SELECT code FROM \`${P}organizations_activities\` WHERE id_organization = ? AND (date_from IS NULL OR date_from <= ?) AND (date_to IS NULL OR date_to >= ?)`, [org.id, date, date]);
	const a = activities(acts.map((x) => x.code), group, date);
	const link = "/settings/organizations/";
	if (a.forbidden.length) push("st_kved", "danger", { list: a.forbidden.join(", ") }, link);
	if (a.group.length) push("st_kved_group", "danger", { list: a.group.join(", "), group }, link);
	if (a.partial.length) push("st_kved_partial", "warning", { list: a.partial.join(", ") }, link);
	if (a.unusual.length) push("st_kved_unusual", "warning", { list: a.unusual.join(", ") }, link);
	if (!acts.length) push("st_kved_none", "info", {}, link);

	const s = staff(profile.employees, group);
	if (s) push("st_employees", "danger", { ...s, group });

	// Покупці: 1 група — лише населення; 2 група надає послуги платникам єдиного податку і населенню
	if (group <= 2) {
		const [rows] = await pool.query(
			`SELECT DISTINCT o.id, o.reference, c.id AS id_client, c.display_name AS name FROM ${T.o} o JOIN ${T.cl} c ON c.id = COALESCE(o.id_client_org, o.id_client) AND c.kind = 'organization'
			  WHERE o.id_organization = ? AND o.deleted_at IS NULL AND o.date_order >= ? AND o.date_order < DATE_ADD(?, INTERVAL 1 DAY)${group === 2 ? ` AND EXISTS (SELECT 1 FROM \`${P}orders_items\` i JOIN \`${P}products\` p ON p.id = i.id_product WHERE i.id_order = o.id AND p.accounting_type IN ('service', 'work'))` : ""}
			  LIMIT 5000`,
			[org.id, ...range]
		);
		const names = new Map();
		const { statusAt } = require("../../../controllers/clients/accounting");
		for (const id of new Set(rows.map((r) => Number(r.id_client)))) {
			const st = group === 2 ? await statusAt(id, date) : null;
			if (!st || !String(st.regime || "").startsWith("single_")) names.set(id, rows.find((r) => Number(r.id_client) === id).name);
		}
		if (names.size) push(`st_buyers_${group}`, "warning", { n: names.size, names: [...names.values()].slice(0, 5).join(", ") }, "/clients/");
	}

	// Підакцизні товари (коди УКТ ЗЕД) у замовленнях року
	const [excise] = await pool.query(
		`SELECT DISTINCT p.id, i.name FROM \`${P}orders_items\` i JOIN ${T.o} o ON o.id = i.id_order JOIN \`${P}products\` p ON p.id = i.id_product
		  WHERE o.id_organization = ? AND o.deleted_at IS NULL AND o.date_order >= ? AND o.date_order < DATE_ADD(?, INTERVAL 1 DAY) AND LEFT(REPLACE(p.hs_code, ' ', ''), 4) IN (?) LIMIT 200`,
		[org.id, ...range, RULES.excise_goods]
	);
	if (excise.length) push("st_excise", "danger", { n: excise.length, names: [...new Set(excise.map((x) => x.name))].slice(0, 3).join(", ") }, "/catalog/products/");

	// Негрошові розрахунки: взаємозаліки за рік з будь-якою стороною
	const [[off]] = await pool.query(`SELECT COUNT(*) AS n, COALESCE(SUM(ABS(amount)), 0) AS s FROM \`${P}settlements\` WHERE id_organization = ? AND kind = 'offset' AND source_ref LIKE '%:a' AND doc_date BETWEEN ? AND ?`, [org.id, ...range]);
	if (Number(off.n)) push("st_noncash", "danger", { n: Number(off.n), amount: Number(off.s).toFixed(2) }, "/finance/settlements/");

	const book = await income.book(org, year);
	if (book.limit_level && book.limit_level !== "ok") push("single_limit", book.limit_level === "warning" ? "warning" : "danger", { pct: book.limit_used_pct, limit: book.limit, total: book.total });
	const extra = book.quarters.reduce((x, q) => x + Number(q.extra_income), 0);
	if (extra > 0) push("st_extra", "warning", { amount: extra.toFixed(2) });

	// Подана декларація 3 групи проти поточної книги
	const [reps] = await pool.query(`SELECT n, data FROM \`${P}modules_accountingua_reports\` WHERE id_organization = ? AND code = 'single3' AND year = ? AND status IN ('sent', 'accepted') ORDER BY id`, [org.id, year]).catch(() => [[]]);
	const last = new Map(reps.map((r) => [Number(r.n), r]));
	for (const [n, r] of last) {
		const now3 = book.quarters.slice(0, n).filter((q) => income.GROUP[q.regime]).reduce((x, q) => x + Number(q.income), 0);
		const declared = Number(require("./decl-sums").sumsOf("single3", r.data).income || 0);
		if (Math.abs(declared - now3) > 1) push("single_changed", "warning", { period: `${year}-Q${n}`, declared: declared.toFixed(2), book: now3.toFixed(2) }, "/modules/accountingUA/reports/");
	}
	return out;
}

/** Щодня: оновити книги доходів платників єдиного податку, доходи й витрати ФОП на загальній системі і повідомити про перехід порога ліміту (70 / 90 / 100 %) */
async function daily() {
	const day = today();
	const year = Number(day.slice(0, 4));
	const t = (k, v) => require("../../../config/i18n/i18n").__({ phrase: k, locale: process.env.APP_LOCALE || "uk" }, v || {});
	const log = require("../../../logging/logging");
	for (const org of await require("./db").orgs(null)) {
		try {
			const p = await fop.profileAt(org.id, day);
			const general = p && fop.isGeneral(p.regime) && org.entity_type === "sole_proprietor";
			if (!p || !(income.GROUP[p.regime] || general)) continue;
			// У січні ще можливі зміни грудня
			if (day.slice(5, 7) === "01") await income.rebuild(org, year - 1);
			if (general) {
				if (day.slice(5, 7) === "01") await require("./general").rebuild(org, year - 1);
				await require("./general").rebuild(org, year);
			}
			const r = await income.rebuild(org, year);
			if (r.missing.length) log.warn(`[accountingUA income] ${org.name}: no NBU rate for ${r.missing.slice(0, 5).join(", ")}`);
			const b = await income.book(org, year);
			if (!b.limit_level || b.limit_level === "ok") continue;
			const resp = await require("../../../controllers/organizations/organizations").responsiblesOn(org.id, day);
			const users = [...new Set(["director", "tax_specialist", "chief_accountant", "accountant"].map((k) => resp[k] && resp[k].id_user).filter(Boolean))];
			// Ключ — рівень і рік: кожен поріг повідомляється один раз
			for (const user of users)
				await require("../../../controllers/notifications").notify({
					type: "finance", channels: ["inapp", "webpush"], audience: { user }, key: `ua_limit_${org.id}_${year}_${b.limit_level}_${user}`, priority: b.limit_level === "warning" ? 5 : 8,
					payload: { title: t("modules.accountingUA.st.n_title", { org: org.name, pct: b.limit_used_pct }), message: t(`modules.accountingUA.tx.limit_${b.limit_level}`), url: "/modules/accountingUA/taxes/", date: new Date().toISOString() },
				});
		} catch (e) {
			log.error(e);
		}
	}
}

module.exports = { check, daily, _test: { activities, staff } };
