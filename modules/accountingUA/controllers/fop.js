"use strict";

/**
 * UA2. Податкові профілі і ФОП.
 *  - Профіль: податковий режим організації з датами — загальна система, загальна з ПДВ, єдиний податок 1–4 груп
 *    (3 група — 5% або 3% з ПДВ). Ставка ЄП 1–2 груп — за рішенням місцевої ради (не більше граничної з довідника параметрів).
 *  - Книга доходів, ліміти груп і податки кварталу — controllers/income.js.
 *  - Календар строків на рік за профілями: авансові ЄП, декларації, сплата, ЄСВ, ПДВ, податок на прибуток.
 * Усі ставки й розміри — з довідника нормативних параметрів ядра (пакет України, data/params.json), з датами дії.
 */
const { pool, T, httpErr, isDate, ymd, pad, monthEnd, monthDay, addDays, ensure } = require("./db");

/*
 * Режими: загальна система (юрособа — податок на прибуток; ФОП — ПДФО з чистого доходу), єдиний податок 1–4 груп,
 * неприбуткова організація, резидент Дія City, нерезидент (постійне представництво). Суфікс _vat — платник ПДВ.
 */
const REGIMES = ["general", "general_vat", "single_1", "single_2", "single_3", "single_3_vat", "single_4", "nonprofit", "nonprofit_vat", "diia_city", "diia_city_vat", "non_resident", "non_resident_vat"];
const isVat = (r) => String(r).endsWith("_vat");
/** Платник податку на прибуток (юрособа): загальна система, Дія City, постійне представництво нерезидента */
const isProfitRegime = (r) => ["general", "diia_city", "non_resident"].includes(String(r).replace(/_vat$/, ""));
/** Загальна система (для ФОП — чистий дохід, ст. 177 ПКУ) */
const isGeneral = (r) => String(r).replace(/_vat$/, "") === "general";
const isNonprofit = (r) => String(r).replace(/_vat$/, "") === "nonprofit";

/* ═══ Профілі ═══ */
async function profiles(idOrg) {
	await ensure();
	const [rows] = await pool.query(`SELECT * FROM ${T.pr} WHERE id_organization = ? ORDER BY date_from DESC`, [Number(idOrg)]);
	return rows.map((r) => ({
		id: Number(r.id),
		regime: r.regime,
		date_from: ymd(r.date_from),
		date_to: ymd(r.date_to),
		single_rate: r.single_rate === null ? null : Number(r.single_rate),
		esv_self: !!r.esv_self,
		employees: r.employees === null ? null : Number(r.employees),
		pn_payers: r.pn_payers || "order",
		pn_nonpayers: r.pn_nonpayers || "order",
		vat_cash: !!r.vat_cash,
		esv_min: !!r.esv_min,
		depreciation: !!r.depreciation,
		note: r.note || "",
	}));
}
async function saveProfile(idOrg, b) {
	await ensure();
	const regime = String(b.regime || "");
	if (!REGIMES.includes(regime)) throw httpErr(400, "modules.accountingUA.e.regime");
	if (!isDate(b.date_from) || (b.date_to && (!isDate(b.date_to) || b.date_to < b.date_from))) throw httpErr(400, "modules.accountingUA.e.date");
	const id = Number(b.id) || 0;
	const [[overlap]] = await pool.query(`SELECT id FROM ${T.pr} WHERE id_organization = ? AND id <> ? AND date_from <= ? AND (date_to IS NULL OR date_to >= ?)`, [
		Number(idOrg),
		id,
		b.date_to || "9999-12-31",
		b.date_from,
	]);
	if (overlap) throw httpErr(409, "modules.accountingUA.e.profile_overlap");
	let rate = b.single_rate === "" || b.single_rate === null || b.single_rate === undefined ? null : Number(b.single_rate);
	if (rate !== null && !(rate >= 0 && rate <= 100)) throw httpErr(400, "modules.accountingUA.e.rate");
	if (!["single_1", "single_2"].includes(regime)) rate = null;
	const row = {
		id_organization: Number(idOrg),
		regime,
		date_from: b.date_from,
		date_to: b.date_to || null,
		single_rate: rate,
		esv_self: b.esv_self ? 1 : 0,
		employees: b.employees === "" || b.employees === null || b.employees === undefined ? null : Math.max(0, Math.min(65535, parseInt(b.employees, 10) || 0)),
		// Порядок складання ПН (п. 201.4 ПКУ): зведена за місяць одному покупцю — платнику; зведена за день на неплатників
		pn_payers: isVat(regime) && PN_PAYERS.includes(b.pn_payers) ? b.pn_payers : "order",
		pn_nonpayers: isVat(regime) && PN_NONPAYERS.includes(b.pn_nonpayers) ? b.pn_nonpayers : "order",
		// Касовий метод: податкові зобов'язання — за датою надходження коштів, кредит — за датою оплати постачальнику
		vat_cash: isVat(regime) && b.vat_cash ? 1 : 0,
		esv_min: isGeneral(regime) && b.esv_min ? 1 : 0,
		depreciation: isGeneral(regime) && b.depreciation ? 1 : 0,
		note: String(b.note || "").trim().slice(0, 500) || null,
	};
	if (id) {
		const [r] = await pool.query(`UPDATE ${T.pr} SET ?, date_edit = NOW() WHERE id = ? AND id_organization = ?`, [row, id, Number(idOrg)]);
		if (!r.affectedRows) throw httpErr(404, "modules.accountingUA.e.not_found");
		return { id };
	}
	const [r] = await pool.query(`INSERT INTO ${T.pr} SET ?, date_add = NOW(), date_edit = NOW()`, [row]);
	return { id: r.insertId };
}
async function removeProfile(idOrg, id) {
	await ensure();
	await pool.query(`DELETE FROM ${T.pr} WHERE id = ? AND id_organization = ?`, [Number(id), Number(idOrg)]);
	return {};
}
const PN_PAYERS = ["order", "monthly"];
const PN_NONPAYERS = ["order", "daily"];
/** Профіль на дату (або null) */
async function profileAt(idOrg, date) {
	const list = await profiles(idOrg);
	return list.find((p) => p.date_from <= date && (!p.date_to || p.date_to >= date)) || null;
}

/* ═══ Календар строків ═══ */
/** Вихідний → наступний робочий день (п. 49.20 ПКУ для декларацій; святкові дні враховує бухгалтер) */
function workday(s) {
	let d = s;
	for (let i = 0; i < 3; i++) {
		const w = new Date(d + "T00:00:00Z").getUTCDay();
		if (w === 6) d = addDays(d, 2);
		else if (w === 0) d = addDays(d, 1);
		else break;
	}
	return d;
}
/**
 * Строки на рік за профілями організації. Кожен пункт: { date, kind, key, period, shifted }.
 * kind: pay | report. key — ключ тексту (modules.accountingUA.cal.*).
 */
async function calendar(idOrg, year, hasVatInvoices) {
	const list = await profiles(idOrg);
	// ФОП на загальній системі — ПДФО з чистого доходу (декларація про майновий стан), а не податок на прибуток
	const [[org]] = await pool.query(`SELECT entity_type FROM ${T.org} WHERE id = ?`, [Number(idOrg)]);
	const fop = !!org && org.entity_type === "sole_proprietor";
	const out = [];
	const push = (date, kind, key, period) => {
		const w = workday(date);
		out.push({ date: w, kind, key, period, shifted: w !== date ? date : null });
	};
	// Квартальні декларації з прибутку — якщо дохід минулого року понад 40 млн грн (п. 137.5) або період вказано вручну
	let base = null;
	const profitBase = async () => (base = base || (await require("./profit").basePeriod(Number(idOrg), Number(year))));
	const active = (from, to) => list.filter((p) => p.date_from <= to && (!p.date_to || p.date_to >= from));
	for (let m = 1; m <= 12; m++) {
		const mStart = `${year}-${pad(m)}-01`;
		const mEnd = monthEnd(mStart);
		const ps = active(mStart, mEnd);
		const per = `${year}-${pad(m)}`;
		for (const p of ps) {
			if (["single_1", "single_2"].includes(p.regime)) {
				push(monthDay(mStart, 0, 20), "pay", "single_advance", per);
				push(monthDay(mStart, 0, 20), "pay", "military_fop", per);
			}
			if (p.regime === "single_4") push(monthDay(mStart, 0, 20), "pay", "military_fop", per);
			if (isVat(p.regime)) {
				push(monthDay(mStart, 1, 20), "report", "vat_declaration", per);
				push(monthDay(mStart, 1, 30), "pay", "vat_pay", per);
			}
		}
		if ([3, 6, 9, 12].includes(m)) {
			const qn = m / 3;
			const qStart = `${year}-${pad(m - 2)}-01`;
			const qPer = `${year}-Q${qn}`;
			for (const p of active(qStart, mEnd)) {
				if (["single_3", "single_3_vat"].includes(p.regime)) {
					push(addDays(mEnd, 40), "report", "single_declaration_q", qPer);
					push(addDays(mEnd, 50), "pay", "single_pay_q", qPer);
					push(addDays(mEnd, 50), "pay", "military_pay_q", qPer);
				}
				if (p.esv_self) push(monthDay(mStart, 1, 19), "pay", "esv_self", qPer); // "до 20 числа" — останній день 19
				// ФОП на загальній системі: аванси ПДФО і військового збору до 20 числа після кварталу, за 4 квартал не платяться (пп. 177.5.1)
				if (isGeneral(p.regime) && fop && qn < 4) {
					push(monthDay(mStart, 1, 19), "pay", "fop_general_advance", qPer);
					push(monthDay(mStart, 1, 19), "pay", "military_general_advance", qPer);
				}
				if (isProfitRegime(p.regime) && !fop && qn < 4 && (await profitBase()) === "quarter") {
					push(addDays(mEnd, 40), "report", "profit_declaration_q", qPer);
					push(addDays(mEnd, 50), "pay", "profit_pay_q", qPer);
				}
			}
		}
	}
	// Річні звіти за попередній рік
	for (const p of active(`${year - 1}-01-01`, `${year - 1}-12-31`)) {
		const prev = String(year - 1);
		if (["single_1", "single_2", "single_4"].includes(p.regime)) push(addDays(`${year - 1}-12-31`, 60), "report", "single_declaration_y", prev);
		if (isProfitRegime(p.regime) && fop) {
			// ФОП на загальній системі: декларація про майновий стан і доходи — до 1 травня, остаточна сплата — 10 днів після граничного строку
			push(`${year}-04-30`, "report", "fop_general_declaration_y", prev);
			push(`${year}-05-10`, "pay", "fop_general_pay_y", prev);
			push(`${year}-05-10`, "pay", "military_general_pay_y", prev);
		} else if (isProfitRegime(p.regime)) {
			push(addDays(`${year - 1}-12-31`, 60), "report", "profit_declaration_y", prev);
			push(addDays(`${year - 1}-12-31`, 70), "pay", "profit_pay_y", prev);
		}
		// Неприбуткова організація: звіт про використання доходів — річний, 60 днів після року
		if (isNonprofit(p.regime)) push(addDays(`${year - 1}-12-31`, 60), "report", "nonprofit_report_y", prev);
	}
	if (hasVatInvoices) for (const d of hasVatInvoices) out.push({ date: d.deadline, kind: "invoice", key: "vat_invoice_deadline", period: d.period, count: d.count });
	const seen = new Set();
	return out
		.filter((x) => {
			const k = x.date + x.key + x.period;
			if (seen.has(k)) return false;
			seen.add(k);
			return true;
		})
		.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

module.exports = { REGIMES, PN_PAYERS, PN_NONPAYERS, isVat, isProfitRegime, isGeneral, isNonprofit, profiles, saveProfile, removeProfile, profileAt, calendar, workday };
