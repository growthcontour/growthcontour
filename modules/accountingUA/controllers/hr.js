"use strict";

/**
 * Кадрові правила України для ядра (sdk.hr): позначки табеля П-5, відпустки, святкові дні, підстави звільнення;
 * друк наказів П-1, П-3, П-4, табеля П-5 і штатного розпису; повідомлення про прийняття працівника J3001005 / F3001005
 * (постанова КМУ № 413) — подається до початку роботи.
 *
 * Святкові дні (ст. 73 КЗпП) під час воєнного стану — звичайні робочі (ч. 6 ст. 6 Закону № 2136): параметр UA_HOLIDAYS_WORK.
 * Після скасування додайте йому значення 0 з потрібної дати в Облік → Нормативні параметри.
 * Норма щорічної відпустки — 24 календарні дні (ст. 6 Закону "Про відпустки"); святкові дні до відпустки не входять (ст. 78-1 КЗпП).
 */
const L = require("../data/hr-uk.json");
const schema = require("./schema");
const { httpErr, isDate, ymd, today } = require("./db");
const { D } = require("../../../helpers/money");

/** Оплата: за середньою, лікарняний, допомога фонду, простій; решта не оплачується */
const PAID = { annual: "average", additional: "average", social: "average", study: "average", maternity: "maternity", sick: "sick", sick_child: "sick", idle: "idle" };
const A = (code, mark, kind, accrual) => ({ code, name: `modules.accountingUA.hr.a.${code}`, mark, kind, ...(PAID[code] ? { pay: PAID[code] } : {}), ...(accrual === false ? { accrual } : {}) });
const ABSENCES = [
	A("annual", "В", "vacation"), A("additional", "Д", "leave"), A("social", "ДО", "leave"), A("study", "Н", "leave"), A("maternity", "ВП", "leave"), A("childcare", "ДД", "leave", false),
	A("unpaid", "НА", "unpaid"), A("unpaid_right", "ДБ", "unpaid"), A("unpaid_war", "БЗ", "unpaid", false),
	A("sick", "ТН", "sick"), A("sick_child", "ТН", "sick"), A("sick_unpaid", "НН", "sick"), A("trip", "ВД", "trip"),
	A("military", "ІН", "absence", false), A("idle", "П", "absence"), A("truancy", "ПР", "absence", false), A("unknown", "НЗ", "absence", false), A("other", "І", "absence"),
];

/* ═══ Святкові дні ═══ */
const FIXED = ["01-01", "03-08", "05-01", "05-08", "06-28", "07-15", "08-24", "10-01", "12-25"];
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const DAY = 86400000;
/** Великдень за юліанською пасхалією, дата — за григоріанським календарем */
function easter(y) {
	const d = (19 * (y % 19) + 15) % 30;
	const e = (2 * (y % 4) + 4 * (y % 7) - d + 34) % 7;
	const n = d + e + 114;
	return Date.UTC(y, Math.floor(n / 31) - 1, (n % 31) + 1) + 13 * DAY;
}
const working = async (date) => {
	const v = await require("../../../controllers/accounting/params").value("UA_HOLIDAYS_WORK", { date, country: "UA" });
	// Пакет ще не оновлено — параметра немає в базі
	return v === undefined || v === null ? date >= "2022-03-24" : Number(v) === 1;
};
// Залишки відпусток усіх працівників питають ті самі роки: результат живе хвилину
const cache = new Map();
function holidays(year) {
	const x = cache.get(year);
	if (x && Date.now() - x.at < 60000) return x.list;
	const list = findHolidays(year);
	cache.set(year, { at: Date.now(), list });
	list.catch(() => cache.delete(year));
	return list;
}
async function findHolidays(year) {
	const e = easter(year);
	const all = [...FIXED.map((d) => `${year}-${d}`), iso(e), iso(e + 49 * DAY)].sort();
	const out = [];
	for (const d of all) if (!(await working(d))) out.push(d);
	return out;
}
/** Вихідний, що збігся зі святковим, переноситься на наступний робочий день (ст. 67 КЗпП) */
async function daysOff(year) {
	const h = await holidays(year);
	const taken = new Set(h);
	const out = [];
	for (const d of h) {
		if (![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())) continue;
		let x = Date.parse(`${d}T00:00:00Z`) + DAY;
		while (taken.has(iso(x)) || [0, 6].includes(new Date(x).getUTCDay())) x += DAY;
		taken.add(iso(x));
		out.push(iso(x));
	}
	return out;
}
/** Нараховано днів: норма × відпрацьовані дні / (365 − святкові дні року), кожен рік окремо */
async function vacation({ days, from, to, excluded }) {
	let sum = D(0);
	for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) {
		const a = from > `${y}-01-01` ? from : `${y}-01-01`;
		const b = to < `${y}-12-31` ? to : `${y}-12-31`;
		const h = await holidays(y);
		const skip = (d) => h.includes(d) || excluded.some((x) => d >= x.from && d <= x.to);
		let n = 0;
		for (let t = Date.parse(`${a}T00:00:00Z`); t <= Date.parse(`${b}T00:00:00Z`); t += DAY) if (!skip(iso(t))) n++;
		sum = sum.plus(D(days).times(n).div(365 - h.length, 10));
	}
	return sum;
}

const provider = { absences: ABSENCES, vacation_days: 24, holidays, days_off: daysOff, vacation, reasons: L.reasons, work_mark: "Р", print: "/modules/accountingUA/hr/print/", notice: "/api/module/accountingUA/hr/notice/", payroll: require("./payroll").payroll };

/* ═══ Друк ═══ */
const core = (name) => require(`../../../controllers/hr/${name}`);
const dt = (d) => (d ? ymd(d).split("-").reverse().join(".") : "");
const n2 = (v) => {
	const [i, f] = D(v || 0).toFixed(2).split(".");
	return `${i.replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0")},${f}`;
};
const nz = (v) => D(v || 0).toString().replace(".", ",");
const nameUk = (a) => require("../../../config/i18n/i18n").__({ phrase: a.name, locale: "uk" });
const filled = (list) => list.filter(([, v]) => v !== "" && v !== null && v !== undefined);

async function orderDoc(req, id, org) {
	const { item: o } = await core("orders").get(req, id);
	const names = await core("staff").names([o.data.id_position], [o.data.id_department], [o.data.id_schedule], [o.data.id_manager]);
	const e = o.id_employment ? await core("staff").jobAt(o.id_employment, o.date_from) : {};
	const d = o.data;
	const f = L.f;
	const place = [[f.position, names.position || ""], [f.code, names.position_code || ""], [f.department, names.department || ""], [f.manager, names.manager || ""], [f.rate, d.rate ? nz(d.rate) : ""], [f.schedule, names.schedule || ""]];
	const pay = d.pay_kind ? [[f.pay, L.pay[d.pay_kind].replace("{a}", n2(d.pay_amount))]] : [];
	const type = ABSENCES.find((a) => a.code === d.type);
	const days = o.date_to ? core("db").daysBetween(o.date_from, o.date_to) - (type && type.kind === "vacation" ? (await core("time").holidaysOf(provider, o.date_from, o.date_to)).size : 0) : null;
	const left = D(d.vacation_left || 0);
	const by = {
		hire: () => [[f.from, dt(o.date_from)], [f.kind, L.kinds[d.employment_kind]], ...place, ...pay, [f.term, dt(d.term_to)], [f.probation, dt(d.probation_to)], [f.liable, d.liable ? L.liable : ""]],
		transfer: () => [[f.from, dt(o.date_from)], ...place],
		pay: () => [[f.from, dt(o.date_from)], [f.position, e.position], ...pay],
		vacation: () => [[f.position, e.position], [f.department, e.department], [f.vacation, type ? nameUk(type) : ""], [f.from, dt(o.date_from)], [f.to, dt(o.date_to)], [f.days, String(days)]],
		trip: () => [[f.position, e.position], [f.department, e.department], [f.place, d.place], [f.purpose, d.purpose], [f.from, dt(o.date_from)], [f.to, dt(o.date_to)], [f.days, String(days)]],
		dismissal: () => [[f.position, e.position], [f.department, e.department], [f.last, dt(o.date_from)], [f.reason, d.reason], [left.sign() < 0 ? f.over : f.left, left.isZero() ? "" : nz(left.abs())]],
		other: () => [],
	};
	return {
		title: o.kind === "other" ? d.title : L.titles[o.kind], form: L.forms[o.kind] || "", number: o.number, date: o.date_doc, void: o.status !== "posted", stamp: L[o.status] || "",
		fields: filled([[f.name, o.name], [f.tab, e.number || d.tab_number || ""], ...by[o.kind]()]), text: o.kind === "other" ? d.text : "", after: filled([[f.basis, o.basis]]),
		signs: [[org.director_title || L.signs.director, org.director], [L.familiar, o.name]],
	};
}
async function timesheetDoc(req, org, period) {
	const s = await core("time").sheet(req, { id_organization: org.id, period });
	const S = L.sheet;
	const mark = (c) => (c === "work" ? provider.work_mark : (ABSENCES.find((a) => a.code === c) || { mark: "Х" }).mark);
	const n = Number(core("db").monthEnd(period).slice(8));
	const used = new Set();
	const rows = s.rows.map((r, i) => [
		String(i + 1), [r.name, r.position].filter(Boolean).join(", "), r.number,
		...r.days.map((d) => {
			if (!d || !d.code) return "";
			used.add(d.code);
			return `${mark(d.code)}${D(d.hours).isZero() ? "" : ` ${nz(d.hours)}`}`;
		}),
		String(r.totals.days), nz(r.totals.hours), nz(r.totals.night), nz(r.totals.overtime), nz(r.totals.holiday), Object.entries(r.totals.absences).map(([c, k]) => `${mark(c)} ${k}`).join(", "),
	]);
	const head = [S.n, S.name, S.tab, ...Array.from({ length: n }, (_, i) => String(i + 1)), S.days, S.hours, S.night, S.overtime, S.holiday, S.absences].map((t) => ({ t }));
	const legend = [...used].map((c) => `${mark(c)} — ${c === "work" ? S.work : ABSENCES.some((a) => a.code === c) ? nameUk(ABSENCES.find((a) => a.code === c)) : S.absences}`).join("; ");
	return {
		title: L.titles.timesheet, form: L.forms.timesheet, date: s.approved ? s.approved.date.slice(0, 10) : today(), void: !s.approved, stamp: L.draft, wide: true, fields: [[S.period, `${dt(`${period}-01`)} – ${dt(core("db").monthEnd(period))}`]],
		tables: [{ head, rows }], after: [[S.legend, legend]], signs: [[L.signs.responsible, ""], [L.signs.hr, ""], [org.director_title || L.signs.director, org.director]],
	};
}
async function staffingDoc(req, org, date) {
	const s = await core("staff").staffing(req, { id_organization: org.id, date });
	const S = L.staff;
	const num = true;
	return {
		title: L.titles.staffing, date: s.date, approve: true,
		tables: [{
			head: [{ t: S.department }, { t: S.position }, { t: S.code }, { t: S.units, num }, { t: S.pay, num }, { t: S.allowance, num }, { t: S.fund, num }],
			rows: s.rows.map((r) => [r.department, r.position, r.position_code, nz(r.units), [...new Set([r.pay_min, r.pay_max].filter((x) => x !== null))].map(n2).join(" – "), r.allowance === null ? "" : n2(r.allowance), n2(r.fund)]),
			foot: [S.total, "", "", nz(s.totals.units), "", "", n2(s.totals.fund)],
		}],
		signs: [[L.signs.hr, ""], [L.signs.accountant, org.accountant]],
	};
}
async function print(req, org, q, details) {
	const o = await details(org, q.date || null);
	const doc = q.doc === "order" ? await orderDoc(req, q.id, o) : q.doc === "timesheet" ? await timesheetDoc(req, { ...o, id: org.id }, String(q.period || "")) : q.doc === "staffing" ? await staffingDoc(req, { ...o, id: org.id }, q.date) : null;
	if (!doc) throw httpErr(404, "modules.accountingUA.e.not_found");
	return { doc, org: o };
}

/* ═══ Повідомлення про прийняття працівника ═══ */
const CATEGORY = { main: "1", external: "2", internal: "2", civil: "4" };
const ddmmyyyy = (d) => `${d.slice(8, 10)}${d.slice(5, 7)}${d.slice(0, 4)}`;
/** Значення полів форми; employee — картка з персональними даними */
function noticeValues(o, e, org, signer) {
	const [last, first] = [e.last_name, e.first_name];
	return {
		HPAGES: "1", H01: "1", HTIN: org.edrpou || org.rnokpp, HNAME: org.name_full || org.name, T1RXXXXG5: [CATEGORY[o.data.employment_kind]], T1RXXXXG6S: [e.tax_id], T1RXXXXG81S: [last], T1RXXXXG82S: [first], T1RXXXXG83S: [e.patronymic || ""],
		T1RXXXXG9: [e.citizenship === "UA" ? "1" : "0"], T1RXXXXG10S: [o.data.employment_kind === "civil" ? "" : o.number], T1RXXXXG11D: [ddmmyyyy(o.date_doc)], T1RXXXXG12D: [ddmmyyyy(o.date_from)], HFILL: ddmmyyyy(today()), HKBOS: signer.code, HBOS: signer.name,
	};
}
async function notice(req, org, b) {
	const sti = String(b.sti || "").replace(/\D/g, "");
	if (!/^\d{4}$/.test(sti)) throw httpErr(400, "modules.accountingUA.e.sti");
	const { item: o } = await core("orders").get(req, b.id);
	if (o.id_organization !== org.id || o.kind !== "hire" || o.status !== "posted") throw httpErr(400, "modules.accountingUA.e.hr_notice");
	const { item: e } = await core("employees").get(req, o.id_employee);
	if (!e.tax_id || !e.citizenship) throw httpErr(400, "modules.accountingUA.e.hr_person");
	const { signerOf, cp1251 } = require("./xml");
	const signer = await signerOf(org, today());
	const form = org.edrpou ? "J3001005" : "F3001005";
	const x = schema.build(form, noticeValues(o, e, org, signer), { tin: org.edrpou || org.rnokpp, sti, periodMonth: Number(today().slice(5, 7)), periodType: 1, year: Number(today().slice(0, 4)), stan: 1, date: today(), cnt: o.id });
	if (x.problems.length) throw httpErr(400, "modules.accountingUA.e.schema", { problems: `${form}: ${x.problems.map((p) => p.field).join(", ")}` });
	return { file: x.file, b64: cp1251(x.xml).toString("base64") };
}

module.exports = { register: (sdk) => sdk.hr.registerProvider("UA", provider), provider, print, notice, _test: { easter: (y) => iso(easter(y)), holidays, daysOff, vacation, noticeValues, isDate } };
