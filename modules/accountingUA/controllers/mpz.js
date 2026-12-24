"use strict";

/**
 * Мінімальне податкове зобов'язання (ст. 38-1, п. 141.9 ПКУ): додатки МПЗ і МПЗ-З до річної декларації з прибутку.
 *   Ділянки — з реєстру інших податків: сільськогосподарські власні (agri) та орендовані (land_lease, land_rent з agri).
 * ФОП: додаток МПЗ декларації про майновий стан (F0122315) і додаток 2 декларації єдиного податку (F0133209, F0134207) —
 * section(): ті самі ділянки, свої рядки сплачених податків, суми з копійками.
 *   Графа 13 — оцінка ділянки × К × М / 12; без оцінки — графа 14: оцінка 1 га ріллі по області × площа × К × М / 12;
 *   зобов'язання ділянки — не менше 700 або 1400 грн за 1 га (рілля від 50 %), графа 18 — найбільше значення.
 *   Місяць набуття права враховується, місяць припинення — ні. Сплачені податки й частку товаровиробництва вводять у декларації.
 */
const { D } = require("../../../helpers/money");
const FORMS = { mpz: "J0114830", list: "J0114930" };
const PAID = [["R031G3", "03.1 податок на прибуток підприємств"], ["R032G3", "03.2 податок на доходи фізичних осіб"], ["R033G3", "03.3 військовий збір"], ["R034G3", "03.4 єдиний податок"], ["R035G3", "03.5 земельний податок"], ["R036G3", "03.6 рентна плата за спеціальне використання води"], ["R037G3", "03.7 20 відсотків витрат на сплату орендної плати"]];
const INPUTS = ["MPZ.R01G3", ...PAID.map(([k]) => `MPZ.${k}`)];

/** Рядок МПЗ-З. r: { k, min, min_arable } */
function plotOf(o, year, r) {
	const { monthShare, termsAt } = require("./other-taxes");
	const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`).filter((m) => !monthShare(o, m, false).isZero());
	const m = months.length;
	const t = termsAt(o, months[m - 1] || `${year}-12`);
	const area = D(o.data.area || 0).round(4);
	const arable = D(o.data.arable || 0).round(4);
	const own = o.kind === "land";
	const share = area.isZero() ? D(0) : arable.div(area, 8).times(100).round(2);
	const part = (v) => v.times(r.k).times(m).div(12, 8).round(2);
	const g13 = t.ngo ? part(D(t.ngo)) : null;
	const g14 = !t.ngo && t.ngo_region ? part(D(t.ngo_region).times(area)) : null;
	const base = g13 || g14 || D(0);
	const perHa = area.isZero() ? D(0) : base.div(area, 8).round(2);
	const high = share.gte(50);
	const floor = D(high ? r.min_arable : r.min);
	// Порівняння — за формою: графа 15 проти повного порога, сама сума порога — пропорційно місяцям
	const low = !o.data.no_min && floor.sign() > 0 && perHa.lt(floor) ? floor.times(area).times(m).div(12, 8).round(2) : null;
	return { name: o.name, cadastre: o.data.cadastre || "", katottg: o.data.katottg || "", no_min: !!o.data.no_min, area, own, arable, other: area.minus(arable), share, ngo: t.ngo ? D(t.ngo).round(2) : null, region: !t.ngo && t.ngo_region ? D(t.ngo_region).round(2) : null, k: D(r.k), m, g13, g14, g15: perHa, g16: high ? low : null, g17: high ? null : low, total: low && low.gt(base) ? low : base };
}
/** Ділянки року: { rows, total } або null, якщо сільськогосподарських угідь немає */
async function forYear(idOrg, year) {
	const list = (await require("./other-taxes").objects(idOrg)).filter((o) => (o.kind === "land_lease" || (["land", "land_rent"].includes(o.kind) && o.data.agri)) && o.date_from <= `${year}-12-31` && (!o.date_to || o.date_to >= `${year}-01-01`));
	if (!list.length) return null;
	const pv = require("./income").pv;
	const [k, min, minArable] = await Promise.all(["UA_MPZ_K", "UA_MPZ_MIN", "UA_MPZ_MIN_ARABLE"].map((c) => pv(c, `${year}-12-31`)));
	return sumPlots(list.map((o) => plotOf(o, year, { k: k || D(0), min: min || D(0), min_arable: minArable || D(0) })));
}
const sumPlots = (all) => {
	const rows = all.filter((x) => x.m > 0);
	return { rows, total: rows.reduce((s, x) => s.plus(x.total), D(0)).round(0) };
};
/** Поля додатків: values(МПЗ), values(МПЗ-З) */
function fieldsOf(x, paid) {
	const col = (f) => x.rows.map(f);
	const n = (v, dp) => (v === null || v.isZero() ? "" : v.toFixed(dp));
	const sum = (f) => x.rows.reduce((s, r) => s.plus(f(r)), D(0)).toFixed(4);
	const g = { 4: (r) => (r.own ? r.arable : D(0)), 5: (r) => (r.own ? r.other : D(0)), 6: (r) => (r.own ? D(0) : r.arable), 7: (r) => (r.own ? D(0) : r.other) };
	const list = {
		T1RXXXXG2S: col((r) => r.cadastre), T1RXXXXG3: col((r) => r.area.toFixed(4)), ...Object.fromEntries(Object.entries(g).map(([c, f]) => [`T1RXXXXG${c}`, col((r) => n(f(r), 4))])),
		T1RXXXXG8: col((r) => r.share.toFixed(2)), T1RXXXXG9: col((r) => n(r.ngo, 2)), T1RXXXXG10: col((r) => n(r.region, 2)), T1RXXXXG11: col((r) => r.k.toFixed(3)), T1RXXXXG12: col((r) => String(r.m)),
		T1RXXXXG13: col((r) => n(r.g13, 2)), T1RXXXXG14: col((r) => n(r.g14, 2)), T1RXXXXG15: col((r) => r.g15.toFixed(2)), T1RXXXXG16: col((r) => n(r.g16, 2)), T1RXXXXG17: col((r) => n(r.g17, 2)), T1RXXXXG18: col((r) => r.total.toFixed(2)),
		R01G3: sum((r) => r.area), ...Object.fromEntries(Object.entries(g).map(([c, f]) => [`R01G${c}`, sum(f)])), R01G18: x.total.toFixed(0),
	};
	return { mpz: { ...paid, H01: "1" }, list };
}

/* ═══ Додатки ФОП ═══ */
const FOP = {
	general: {
		form: "F0122315",
		paid: [["R021G3", "02.1 ПДФО і військовий збір з доходу від продажу власної сільськогосподарської продукції"], ["R022G3", "02.2 ПДФО і військовий збір з доходів працівників, підрядників і за договорами оренди сільськогосподарської землі"], ["R023G3", "02.3 єдиний податок (якщо протягом року змінено систему оподаткування)"], ["R024G3", "02.4 земельний податок за сільськогосподарські угіддя"], ["R025G3", "02.5 рентна плата за спеціальне використання води"], ["R026G3", "02.6 20 відсотків витрат на оренду сільськогосподарської землі в юридичних осіб, держави або громади"]],
	},
	single: {
		form: { F0103309: "F0133209", F0103407: "F0134207" },
		paid: [["R021G3", "02.1 єдиний податок"], ["R022G3", "02.2 ПДФО і військовий збір з продажу власної сільськогосподарської продукції (якщо протягом року змінено систему оподаткування)"], ["R023G3", "02.3 військовий збір платника єдиного податку"], ["R024G3", "02.4 ПДФО з доходів працівників і підрядників"], ["R025G3", "02.5 військовий збір з доходів працівників і підрядників"], ["R026G3", "02.6 ПДФО з доходів за договорами оренди сільськогосподарської землі"], ["R027G3", "02.7 військовий збір з доходів за договорами оренди"], ["R028G3", "02.8 земельний податок (якщо протягом року змінено систему оподаткування)"], ["R029G3", "02.9 рентна плата за спеціальне використання води"]],
		rent: ["R03G3", "03 20 відсотків витрат на оренду сільськогосподарської землі в юридичних осіб, держави або громади"],
	},
};
const inputsOf = (kind) => [...FOP[kind].paid.map(([k]) => `MPZ.${k}`), ...(FOP[kind].rent ? [`MPZ.${FOP[kind].rent[0]}`] : [])];
/** Суму розділити за вагами; копійки округлення — в останній частці */
function shares(total, weights) {
	const all = weights.reduce((s, w) => s.plus(w), D(0));
	let left = D(total);
	const last = weights.reduce((x, w, i) => (D(w).isZero() ? x : i), -1);
	return weights.map((w, i) => {
		if (all.isZero() || D(w).isZero()) return D(0);
		const v = i === last ? left : D(total).times(w).div(all, 12).round(2);
		left = left.minus(v);
		return v;
	});
}
/** num(код) — введене значення. → { rows: рядки звіту, diff: позитивна різниця, values: поля додатка, tables } */
function section(kind, plots, num) {
	const cfg = FOP[kind];
	const list = plots.rows;
	const total = list.reduce((s, r) => s.plus(r.total), D(0)).round(2);
	const rows = [];
	const values = { R01G3: total.toFixed(2) };
	const add = (code, label, value, x = {}) => rows.push({ code: `MPZ.${code}`, label, input: !!x.input, bold: !!x.bold, pay: false, cols: [{ field: null, value: D(value).toFixed(2) }] });
	rows.push({ code: "hmpz", label: "Додаток МПЗ. Мінімальне податкове зобов'язання за сільськогосподарські угіддя", header: true, cols: [] });
	add("R01G3", "01 Загальне мінімальне податкове зобов'язання", total);
	let paid = D(0);
	for (const [k, label] of cfg.paid) {
		const v = num(`MPZ.${k}`);
		add(k, label, v, { input: true });
		values[k] = v.toFixed(2);
		paid = paid.plus(v);
	}
	values.R02G3 = paid.toFixed(2);
	add("R02G3", "02 Сплачено податків, зборів і платежів, усього", paid);
	const rent = cfg.rent ? num(`MPZ.${cfg.rent[0]}`) : D(0);
	if (cfg.rent) {
		add(cfg.rent[0], cfg.rent[1], rent, { input: true });
		values.R03G3 = rent.toFixed(2);
	}
	const left = total.minus(paid).minus(rent);
	const diff = left.sign() > 0 ? left : D(0);
	values[cfg.rent ? "R04G3" : "R03G3"] = diff.toFixed(2);
	add(cfg.rent ? "R04G3" : "R03G3", cfg.rent ? "04 Позитивна різниця (01 - 02 - 03)" : "03 Позитивна різниця (01 - 02)", diff, { bold: true });

	const col = (f) => list.map(f);
	const n = (v, dp) => (v === null || D(v).isZero() ? "" : D(v).toFixed(dp));
	const withNgo = (r) => (r.g13 ? r.total : D(0));
	const noNgo = (r) => (r.g13 ? D(0) : r.total);
	const sum = (f, dp = 2) => list.reduce((s, r) => s.plus(f(r)), D(0)).toFixed(dp);
	const t = (g, f) => (values[`T1RXXXX${g}`] = col(f));
	t("G2S", (r) => (/^\d{10}:\d{2}:\d{3}:\d{4}$/.test(r.cadastre) ? r.cadastre : ""));
	if (kind === "general") {
		const area = shares("100", list.map((r) => r.area));
		const tax = shares(diff, list.map((r) => r.area));
		t("G3S", (r) => r.katottg);
		t("G4", (r) => (r.own ? r.area.toFixed(4) : ""));
		t("G5", (r) => (r.own ? "" : r.area.toFixed(4)));
		t("G6", (r) => n(r.ngo, 2));
		t("G7", (r) => n(r.region, 2));
		t("G8", (r) => r.k.toFixed(3));
		t("G9", (r) => String(r.m));
		t("G10", (r) => n(withNgo(r), 2));
		t("G11", (r) => n(noNgo(r), 2));
		values.T1RXXXXG13 = area.map((v) => v.toFixed(2));
		values.T1RXXXXG14 = tax.map((v) => v.toFixed(2));
		Object.assign(values, { R001G10: sum(withNgo), R001G11: sum(noNgo), R001G12: total.toFixed(2) });
	} else {
		const lease = shares(rent, list.map((r) => (r.own ? D(0) : r.area)));
		t("G3", (r) => (r.own ? r.area.toFixed(4) : ""));
		t("G4", (r) => (r.own ? r.share.toFixed(2) : ""));
		t("G5", (r) => (r.own ? "" : r.area.toFixed(4)));
		t("G6", (r) => (r.own ? "" : r.share.toFixed(2)));
		t("G7", (r) => n(r.ngo, 2));
		t("G8", (r) => n(r.region, 2));
		t("G9", (r) => r.k.toFixed(3));
		t("G10", (r) => String(r.m));
		t("G11", (r) => n(withNgo(r), 2));
		t("G12", (r) => n(noNgo(r), 2));
		values.T1RXXXXG14 = lease.map((v) => n(v, 2));
		Object.assign(values, { R002G3: sum((r) => (r.own ? r.area : D(0)), 4), R002G5: sum((r) => (r.own ? D(0) : r.area), 4), R002G11: sum(withNgo), R002G12: sum(noNgo), R002G13: total.toFixed(2), R002G14: rent.toFixed(2) });
	}
	return {
		rows, diff, values,
		annex: { key: "mpz", title: "Додаток МПЗ. Ділянки", tables: [{ title: "", cols: [{ h: "Ділянка" }, { h: "Площа, га" }, { h: "Рілля, %" }, { h: "Місяців" }, { h: "Мінімальне зобов'язання", f: "m2" }], rows: list.map((r) => [[r.name, r.cadastre].filter(Boolean).join(", "), r.area.toFixed(4), r.share.toFixed(2), String(r.m), r.total.toFixed(2)]), totals: [{ label: "Усього", value: total.toFixed(2) }] }] },
		check: { code: "mpz_region", level: "warning", ok: list.every((r) => r.g13 || r.g14 || r.no_min), name: "Ділянки без грошової оцінки: зобов'язання пораховано лише за мінімумом на гектар. Вкажіть оцінку ділянки або 1 га ріллі по області" },
	};
}

module.exports = { FOP, inputsOf, section, FORMS, PAID, INPUTS, forYear, fieldsOf, _test: { shares, plotOf, sumPlots } };
