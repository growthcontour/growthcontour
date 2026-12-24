"use strict";

/**
 * Податкові зобов'язання за п. 198.5 і ст. 199 ПКУ; річний перерахунок частки (пункт 50).
 *
 *  - Використання придбаного вказується у вхідній ПН (usage_kind): taxable — лише оподатковувані операції; mixed — частково
 *    (ст. 199); exempt / notobj / nonbiz — повністю у звільнених / не об'єкт / негосподарських операціях (п. 198.5).
 *  - Щомісяця (build) з податкового кредиту місяця складаються зведені ПН останнім днем місяця: ІПН 600000000000, покупець —
 *    власне найменування, рядки — дати й номери вхідних ПН:
 *      п. 198.5 — код зведеної 1, повна база; окрема ПН на кожну причину (09 звільнені, 08 не об'єкт, 13 негосподарські);
 *      п. 199.1 — код зведеної 2, база × частка використання в неоподатковуваних операціях.
 *  - Частка оподатковуваних операцій (ЧВ) = оподатковувані обсяги × 100 / усі обсяги, два знаки. Протягом року діє частка
 *    минулого року (п. 199.2); якщо минулого року неоподатковуваних операцій не було — частка першого місяця, у якому вони
 *    з'явились (п. 199.3). Обсяги — видані ПН / РК (без ПН за п. 198.5 / 199.1) і операції "не об'єкт" з додатка 4 декларацій;
 *    обсяги року можна вказати вручну (<prefix>modules_accountingua_vat_share), якщо їх немає в системі.
 *  - Річний перерахунок (recalc, п. 199.4): за фактичною часткою року — РК від 31.12 до кожної зведеної ПН за п. 199.1.
 *  - Проведення (провайдер "ua_vat_comp"): vat_comp — Дт 949 Кт 6412 (для зменшення навпаки) і рядки "output" регістру.
 */
const money = require("../../../helpers/money");
const { pool, P, T, httpErr, isDate, pad, ymd, monthEnd, ensure: ensureDb } = require("./db");

const D = (v) => money.D(v || 0);
const r2 = (v) => D(v).round(2).toString();
const TS = `\`${P}modules_accountingua_vat_share\``;
const SOURCE = "ua_vat_comp";
/** Використання → код зведеної ПН, тип причини за замовчуванням, частина джерела */
const KINDS = {
	mixed: { summary: 2, reason: "09" },
	exempt: { summary: 1, reason: "09" },
	notobj: { summary: 1, reason: "08" },
	nonbiz: { summary: 1, reason: "13" },
};
const COLS = [
	["STD", "20"],
	["R14", "14"],
	["R7", "7"],
];

let ready = null;
function ensure() {
	if (!ready)
		ready = (async () => {
			await ensureDb();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TS} (
			  id_organization INT UNSIGNED NOT NULL,
			  year SMALLINT UNSIGNED NOT NULL,
			  total DECIMAL(18,2) NOT NULL COMMENT 'Загальний обсяг постачання без ПДВ',
			  taxable DECIMAL(18,2) NOT NULL COMMENT 'Обсяг оподатковуваних операцій (з нульовою ставкою)',
			  note VARCHAR(500) NULL,
			  id_user INT UNSIGNED NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id_organization, year)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Обсяги постачання року для частки за ст. 199 ПКУ, вказані вручну'`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}

/** Частка оподатковуваних операцій, % (два знаки) або null, якщо обсягів немає */
function shareOf(v) {
	const total = D(v.total);
	if (total.sign() <= 0) return null;
	const s = D(v.taxable).times(100).div(total, 6).round(2);
	return s.sign() < 0 ? "0" : s.gt(100) ? "100" : s.toString();
}

/** Обсяги операцій "не об'єкт" з додатка 4 збережених декларацій ПДВ: Map("YYYY-MM" → сума) */
async function notObjectVolumes(idOrg, year) {
	const [rows] = await pool
		.query(`SELECT id, n, inputs FROM \`${P}modules_accountingua_reports\` WHERE id_organization = ? AND code = 'vat' AND year = ? ORDER BY id`, [Number(idOrg), Number(year)])
		.catch(() => [[]]);
	const { lines } = require("./vatdecl");
	const out = new Map();
	for (const r of rows) {
		const inp = typeof r.inputs === "string" ? JSON.parse(r.inputs || "{}") : r.inputs || {};
		let sum = D(0);
		for (const k of ["d4_notobj", "d4_abroad"]) for (const l of lines(inp[k])) sum = sum.plus(money.isNumeric(l[2]) ? l[2] : 0);
		out.set(`${year}-${pad(r.n)}`, sum); // останній звіт місяця перекриває попередні
	}
	return out;
}

/** Обсяги постачання: { total, taxable, months: Map("YYYY-MM" → { total, taxable }) } */
async function volumes(idOrg, from, to) {
	const { outRows } = require("./vat");
	const months = new Map();
	const add = (m, total, taxable) => {
		const e = months.get(m) || { total: D(0), taxable: D(0) };
		months.set(m, { total: e.total.plus(total), taxable: e.taxable.plus(taxable) });
	};
	for (const x of await outRows(idOrg, from, to)) {
		if (["comp", "comp_rk"].includes(x.source_type) || x.source_part === "min") continue;
		const taxable = D(x.base_20).plus(x.base_14).plus(x.base_7).plus(x.base_0);
		add(x.effective.slice(0, 7), taxable.plus(x.base_exempt), taxable);
	}
	for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++)
		for (const [m, v] of await notObjectVolumes(idOrg, y)) if (m >= from.slice(0, 7) && m <= to.slice(0, 7)) add(m, v, D(0));
	let total = D(0);
	let taxable = D(0);
	for (const e of months.values()) (total = total.plus(e.total)), (taxable = taxable.plus(e.taxable));
	return { total: total.toString(), taxable: taxable.toString(), months };
}

/** Обсяги року: вказані вручну або з документів */
async function yearVolumes(idOrg, year) {
	await ensure();
	const [[m]] = await pool.query(`SELECT total, taxable, note FROM ${TS} WHERE id_organization = ? AND year = ?`, [Number(idOrg), Number(year)]);
	if (m) return { year: Number(year), total: r2(m.total), taxable: r2(m.taxable), manual: true, note: m.note || "", share: shareOf(m) };
	const v = await volumes(idOrg, `${year}-01-01`, `${year}-12-31`);
	return { year: Number(year), total: r2(v.total), taxable: r2(v.taxable), manual: false, note: "", share: shareOf(v), months: v.months };
}

/**
 * Частка, що застосовується в місяці: { share, basis, total, taxable, period }.
 * basis: prev_year — минулий рік (п. 199.2); first — перший місяць неоподатковуваних операцій (п. 199.3); none — таких операцій немає.
 */
async function shareFor(idOrg, month) {
	const y = Number(month.slice(0, 4));
	const prev = await yearVolumes(idOrg, y - 1);
	if (prev.share !== null && D(prev.share).lt(100)) return { share: prev.share, basis: "prev_year", total: prev.total, taxable: prev.taxable, period: String(y - 1) };
	const cur = await volumes(idOrg, `${y}-01-01`, monthEnd(`${month}-01`));
	const first = [...cur.months.keys()].sort().find((m) => cur.months.get(m).total.gt(cur.months.get(m).taxable));
	if (first) {
		const v = cur.months.get(first);
		return { share: shareOf(v), basis: "first", total: r2(v.total), taxable: r2(v.taxable), period: first };
	}
	return { share: "100", basis: "none", total: prev.total, taxable: prev.taxable, period: String(y - 1) };
}

async function saveYear(idOrg, b, idUser) {
	await ensure();
	const year = parseInt(b.year, 10);
	if (!(year >= 2000 && year <= 2100)) throw httpErr(400, "modules.accountingUA.e.date");
	const clear = (v) => String(v === undefined || v === null ? "" : v).replace(/\s/g, "").replace(",", ".");
	const total = clear(b.total);
	const taxable = clear(b.taxable);
	if (total === "" && taxable === "") await pool.query(`DELETE FROM ${TS} WHERE id_organization = ? AND year = ?`, [Number(idOrg), year]);
	else {
		if (!money.isNumeric(total) || !money.isNumeric(taxable) || D(total).sign() <= 0 || D(taxable).sign() < 0 || D(taxable).gt(total)) throw httpErr(400, "modules.accountingUA.e.share");
		await pool.query(`INSERT INTO ${TS} (id_organization, year, total, taxable, note, id_user, date_edit) VALUES (?, ?, ?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE total = VALUES(total), taxable = VALUES(taxable), note = VALUES(note), id_user = VALUES(id_user), date_edit = NOW()`, [
			Number(idOrg),
			year,
			total,
			taxable,
			String(b.note || "").trim().slice(0, 500) || null,
			idUser || null,
		]);
	}
	return state(idOrg, `${year + 1}-01`);
}

/**
 * Рядки зведеної ПН за рядками кредиту: за кожною вхідною ПН і ставкою — частка k бази й ПДВ.
 * Повертає { sums, lines } або null (нульова сума).
 */
function compDoc(rows, k) {
	const { sums } = require("./vat");
	const parts = [];
	const lines = [];
	for (const r of rows)
		for (const [rate, c] of COLS) {
			if (D(r.amounts[`vat_${c}`]).isZero()) continue;
			const base = D(r.amounts[`base_${c}`]).times(k).round(2);
			const vat = D(r.amounts[`vat_${c}`]).times(k).round(2);
			if (vat.isZero()) continue;
			parts.push({ rate, base: base.toString(), amount: vat.toString() });
			lines.push({ name: `${r.inv.date.split("-").reverse().join(".")} № ${r.inv.number}`, kind: "comp", uktzed: "", dkpp: "", unit: "грн", unit_code: "", qty: "1", price: base.toString(), rate, base: base.toString(), vat: vat.toString() });
		}
	if (!parts.length) return null;
	return { sums: sums(parts, 1), lines };
}
const usageRows = (rows, kind) => rows.filter((r) => r.inv.kind === "pn" && (r.inv.usage_kind || "taxable") === kind);

/** Скласти зведені ПН за п. 198.5 / 199.1 за місяць YYYY-MM */
async function build(idOrg, month) {
	await ensure();
	if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) throw httpErr(400, "modules.accountingUA.e.date");
	const vat = require("./vat");
	const from = `${month}-01`;
	const to = monthEnd(from);
	const rows = await require("./vatin").creditRows(idOrg, from, to);
	const share = await shareFor(idOrg, month);
	const own = await vat.ownParty(idOrg);
	const stat = { created: 0, updated: 0, kept: 0, removed: 0, share: share.share };
	for (const [kind, def] of Object.entries(KINDS)) {
		const k = kind === "mixed" ? D(100).minus(share.share).div(100, 6) : D(1);
		const doc = compDoc(usageRows(rows, kind), k);
		const key = [Number(idOrg), Number(month.replace("-", "")), kind];
		if (!doc) {
			const [old] = await pool.query(`SELECT id FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND source_type = 'comp' AND source_id = ? AND source_part = ? AND status = 'draft'`, key);
			for (const o of old) (await vat.remove(idOrg, o.id), stat.removed++);
			continue;
		}
		const r = await vat.upsertOut(idOrg, {
			kind: "pn",
			date: to,
			party_name: own.name,
			party_ipn: vat.COMP_IPN,
			reason_type: def.reason,
			summary_code: def.summary,
			not_issued: 1,
			source_type: "comp",
			source_id: key[1],
			source_part: kind,
			...doc,
			note: kind === "mixed" ? `ст. 199: ${share.share}% (${share.period})` : "п. 198.5",
		});
		r.created ? stat.created++ : r.updated ? stat.updated++ : stat.kept++;
		await enqueue(r.id);
	}
	return stat;
}

/**
 * Річний перерахунок (п. 199.4): за фактичною часткою року до кожної зведеної ПН за п. 199.1 — РК від 31.12
 * на різницю між зобов'язанням за фактичною часткою і нарахованим.
 */
async function recalc(idOrg, year) {
	await ensure();
	const y = parseInt(year, 10);
	if (!(y >= 2000 && y <= 2100)) throw httpErr(400, "modules.accountingUA.e.date");
	const vat = require("./vat");
	const fact = await yearVolumes(idOrg, y);
	if (fact.share === null) throw httpErr(400, "modules.accountingUA.e.share_empty");
	const k = D(100).minus(fact.share).div(100, 6);
	const stat = { created: 0, updated: 0, kept: 0, removed: 0, share: fact.share };
	const [pns] = await pool.query(`SELECT * FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND kind = 'pn' AND source_type = 'comp' AND source_part = 'mixed' AND status <> 'cancelled' AND YEAR(date) = ? ORDER BY date`, [Number(idOrg), y]);
	for (const p of pns) {
		const month = ymd(p.date).slice(0, 7);
		const rows = usageRows(await require("./vatin").creditRows(idOrg, `${month}-01`, ymd(p.date)), "mixed");
		const need = compDoc(rows, k);
		const parts = [];
		const lines = [];
		for (const [rate, c] of COLS) {
			const base = D(need ? need.sums[`base_${c}`] : 0).minus(p[`base_${c}`]).round(2);
			const v = D(need ? need.sums[`vat_${c}`] : 0).minus(p[`vat_${c}`]).round(2);
			if (v.isZero()) continue;
			parts.push({ rate, base: base.toString(), amount: v.toString() });
			lines.push({ name: `Перерахунок частки за ${y} рік: ${fact.share}%`, kind: "comp", uktzed: "", dkpp: "", unit: "грн", unit_code: "", qty: base.sign() < 0 ? "-1" : "1", price: base.abs().toString(), rate, base: base.toString(), vat: v.toString() });
		}
		const src = Number(month.replace("-", ""));
		if (!parts.length) {
			const [old] = await pool.query(`SELECT id FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND source_type = 'comp_rk' AND source_id = ? AND status = 'draft'`, [Number(idOrg), src]);
			for (const o of old) (await vat.remove(idOrg, o.id), stat.removed++);
			continue;
		}
		const r = await vat.upsertOut(idOrg, {
			kind: "rk",
			date: `${y}-12-31`,
			id_parent: Number(p.id),
			party_name: p.party_name,
			party_ipn: vat.COMP_IPN,
			reason_type: p.reason_type,
			summary_code: 2,
			not_issued: 1,
			source_type: "comp_rk",
			source_id: src,
			source_part: "annual",
			sums: vat.sums(parts, 1),
			lines,
			note: `ст. 199.4: ${fact.share}%`,
		});
		r.created ? stat.created++ : r.updated ? stat.updated++ : stat.kept++;
		await enqueue(r.id);
	}
	return stat;
}

/** Стан для сторінки: частка місяця, обсяги минулого й поточного року, податковий кредит місяця за використанням, документи року */
async function state(idOrg, month) {
	await ensure();
	const m = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(month)) ? String(month) : new Date().toISOString().slice(0, 7);
	const y = Number(m.slice(0, 4));
	const from = `${m}-01`;
	const strip = ({ months, ...v }) => v; // eslint-disable-line no-unused-vars
	const rows = await require("./vatin").creditRows(idOrg, from, monthEnd(from));
	const usage = {};
	for (const r of rows) if (r.inv.kind === "pn") usage[r.inv.usage_kind || "taxable"] = D(usage[r.inv.usage_kind || "taxable"]).plus(r.amounts.vat);
	const [docs] = await pool.query(`SELECT id, kind, number, date, vat, status, source_type, source_part FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND source_type IN ('comp', 'comp_rk') AND YEAR(date) = ? ORDER BY date, id`, [Number(idOrg), y]);
	return {
		month: m,
		share: await shareFor(idOrg, m),
		prev: strip(await yearVolumes(idOrg, y - 1)),
		cur: strip(await yearVolumes(idOrg, y)),
		usage: Object.fromEntries(Object.entries(usage).map(([k, v]) => [k, r2(v)])),
		docs: docs.map((d) => ({ id: Number(d.id), kind: d.kind, number: d.number, date: ymd(d.date), vat: r2(d.vat), status: d.status, source_type: d.source_type, usage: d.source_type === "comp" ? d.source_part : "mixed" })),
	};
}

/* ═══ Проведення ═══ */
async function enqueue(id) {
	await require("../../../controllers/accounting/posting").enqueue(null, SOURCE, Number(id));
}
async function load(id) {
	await ensure();
	const [[x]] = await pool.query(`SELECT * FROM ${T.vi} WHERE id = ? AND direction = 'out' AND source_type IN ('comp', 'comp_rk')`, [Number(id)]);
	const { outDate } = require("./vat")._build;
	// Зменшення (РК) — лише після реєстрації, як у декларації
	const date = x ? outDate(x) : null;
	if (!x || !date || D(x.vat).isZero()) return [];
	const calc = await require("./vatin").calcOf(x);
	return [
		{
			doc_type: "vat_comp",
			ref: String(x.id),
			id_organization: Number(x.id_organization),
			date,
			date_doc: ymd(x.date),
			description: `${x.kind === "rk" ? "РК" : "ПН"} ${x.number} · ${x.source_part === "mixed" || x.source_type === "comp_rk" ? "ст. 199 ПКУ" : "п. 198.5 ПКУ"}`,
			vars: { doc: { id: Number(x.id), number: x.number, vat: D(x.vat).abs().round(2).toString(), sign: D(x.vat).sign() < 0 ? -1 : 1 } },
			tax: calc ? { direction: "output", calc, party: null, currency: "UAH", k: "1", sign: 1 } : null,
		},
	];
}
async function listIds(from, to, idOrg) {
	const [rows] = await pool.query(`SELECT id FROM ${T.vi} WHERE direction = 'out' AND source_type IN ('comp', 'comp_rk') AND date BETWEEN ? AND ?${idOrg ? " AND id_organization = ?" : ""}`, idOrg ? [from, to, idOrg] : [from, to]);
	return rows.map((r) => Number(r.id));
}
function registerProvider() {
	require("../../../controllers/accounting/posting").registerProvider(SOURCE, { docTypes: ["vat_comp"], load, list: listIds });
}

/** Перевірки періоду: придбання для неоподатковуваних операцій без зведеної ПН; грудень без річного перерахунку */
async function checks199(idOrg, from, to) {
	await ensure();
	if (!isDate(from) || !isDate(to)) return [];
	const out = [];
	for (let m = from.slice(0, 7); m <= to.slice(0, 7); ) {
		const rows = await require("./vatin").creditRows(idOrg, `${m}-01`, monthEnd(`${m}-01`));
		const kinds = Object.keys(KINDS).filter((k) => usageRows(rows, k).some((r) => !D(r.amounts.vat).isZero()));
		if (kinds.length) {
			const [have] = await pool.query(`SELECT source_part FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND source_type = 'comp' AND source_id = ? AND status <> 'cancelled'`, [Number(idOrg), Number(m.replace("-", ""))]);
			const share = kinds.includes("mixed") ? await shareFor(idOrg, m) : null;
			if (kinds.some((k) => !have.some((h) => h.source_part === k) && !(k === "mixed" && D(share.share).gte(100)))) out.push({ level: "warning", code: "comp_missing", period: m });
			if (kinds.includes("mixed") && share.basis === "none") out.push({ level: "info", code: "share_none", period: m });
		}
		const [y, mm] = m.split("-").map(Number);
		if (mm === 12) {
			const [[n]] = await pool.query(
				`SELECT SUM(source_type = 'comp' AND source_part = 'mixed') AS pn, SUM(source_type = 'comp_rk') AS rk FROM ${T.vi} WHERE id_organization = ? AND direction = 'out' AND source_type IN ('comp', 'comp_rk') AND status <> 'cancelled' AND YEAR(date) = ?`,
				[Number(idOrg), y]
			);
			if (Number(n && n.pn) && !Number(n && n.rk)) out.push({ level: "warning", code: "share_recalc", period: String(y) });
		}
		m = mm === 12 ? `${y + 1}-01` : `${y}-${pad(mm + 1)}`;
	}
	return out;
}

module.exports = { SOURCE, KINDS, ensure, volumes, yearVolumes, shareFor, saveYear, build, recalc, state, load, registerProvider, checks199, _test: { shareOf, compDoc } };
