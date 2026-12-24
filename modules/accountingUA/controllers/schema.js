"use strict";

/**
 * Електронні форми за схемами ДПС (data/schemas.json — зведені XSD: порядок полів, типи, обов'язковість).
 *   build(form, values, head) — XML документа: поля — у порядку схеми, числа — у форматі типу; до формування перевіряється
 *                               кожне поле. Проблеми — у problems: [{ field, code }], XML тоді не створюється.
 *   Таблиці форми (позначка * у схемі): значення — масив рядків, кожен виходить з номером ROWNUM.
 *   code: unknown — поля немає у формі, required — обов'язкове не заповнене, format — значення не відповідає типу.
 */
const money = require("../../../helpers/money");
const SCHEMA = require("../data/schemas.json");

const D = (v) => money.D(v);
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const empty = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);
const patterns = new Map();
const matches = (p, v) => {
	if (!patterns.has(p)) patterns.set(p, new RegExp(`^(?:${p})$`));
	return patterns.get(p).test(v);
};

const has = (form) => !!SCHEMA.forms[form];
const formOf = (form) => SCHEMA.forms[form] || null;
const typeOf = (form, field) => ((formOf(form) || { fields: [] }).fields.find((f) => f[0] === field) || [])[1] || null;
/** Кількість десяткових знаків типу (decimal0 / 1 / 2) або null */
const decimals = (type) => (/^decimal\d$/.test(type || "") ? Number(type.slice(-1)) : null);
const format = (type, v) => {
	const dp = decimals(type);
	return dp === null || !money.isNumeric(String(v)) ? String(v) : D(v).round(dp).toFixed(dp);
};
/** Значення за фасетами типу XSD */
function valid(type, v) {
	const t = SCHEMA.types[type];
	if (!t) return false;
	if (t.enum && !t.enum.includes(v)) return false;
	if (t.length && v.length !== Number(t.length)) return false;
	if (t.minLength && v.length < Number(t.minLength)) return false;
	if (t.maxLength && v.length > Number(t.maxLength)) return false;
	if (t.pattern && !t.pattern.some((p) => matches(p, v))) return false;
	if (/integer|int$|unsignedLong/i.test(t.base) && !/^-?\d+$/.test(v)) return false;
	if (/^(nonNegativeInteger|unsignedLong)$/.test(t.base) && v.startsWith("-")) return false;
	if (t.base === "decimal" && !money.isNumeric(v)) return false;
	if (t.minInclusive && D(v).lt(t.minInclusive)) return false;
	if (t.maxInclusive && D(v).gt(t.maxInclusive)) return false;
	return true;
}

/** Тіло документа: { xml, problems } */
function body(form, values) {
	const f = formOf(form);
	if (!f) return { xml: "", problems: [{ field: form, code: "unknown" }] };
	const names = new Set(f.fields.map((x) => x[0]));
	const problems = Object.keys(values).filter((k) => !empty(values[k]) && !names.has(k)).map((field) => ({ field, code: "unknown" }));
	const groups = new Map();
	const out = [];
	for (const [name, type, required, group, table] of f.fields) {
		const raw = values[name];
		if (group) groups.set(group, (groups.get(group) || 0) + (empty(raw) ? 0 : 1));
		if (empty(raw)) {
			if (required) problems.push({ field: name, code: "required" });
			continue;
		}
		if (table) {
			for (const [i, x] of [].concat(raw).entries()) {
				// Порожня клітинка необов'язкової графи пропускається, номери решти рядків не змінюються
				if (empty(x)) required && problems.push({ field: name, code: "required" });
				else if (!valid(type, format(type, x))) problems.push({ field: name, code: "format" });
				else out.push(`<${name} ROWNUM="${i + 1}">${esc(format(type, x))}</${name}>`);
			}
			continue;
		}
		const v = format(type, raw);
		if (!valid(type, v)) problems.push({ field: name, code: "format" });
		out.push(`<${name}>${esc(v)}</${name}>`);
	}
	for (const [g, n] of groups) if (n > 1 || (!n && !g.endsWith("?"))) problems.push({ field: f.fields.filter((x) => x[3] === g).map((x) => x[0]).join(" / "), code: "required" });
	return { xml: out.join(""), problems };
}

/** Назва файлу за форматом електронного документа ДПС */
const fileName = (form, head) =>
	`${head.sti}${String(head.tin).padStart(10, "0").slice(-10)}${form}${head.stan}00${String(head.cnt || 1).padStart(7, "0")}${head.periodType}${String(head.periodMonth).padStart(2, "0")}${head.year}${head.sti}.xml`;

/**
 * Документ: head — { tin, sti, periodMonth, periodType, year, stan, date (YYYY-MM-DD), links, cnt }; cnt — номер однотипного документа в періоді; links — пов'язані документи
 * пакета [{ type: 1 — додаток, 2 — основний, form, cnt }].
 */
function build(form, values, head) {
	const b = body(form, values);
	if (b.problems.length) return { form, problems: b.problems, file: "", xml: "" };
	const f = formOf(form);
	const el = (t, v) => (empty(v) ? `<${t} xsi:nil="true"/>` : `<${t}>${esc(v)}</${t}>`);
	const d = head.date;
	const cnt = String(head.cnt || 1);
	const linked = (head.links || [])
		.map(({ type, form: x, cnt: n }, i) => {
			const c = formOf(x).head;
			return `<DOC NUM="${i + 1}" TYPE="${type}">${[["C_DOC", c.C_DOC], ["C_DOC_SUB", c.C_DOC_SUB], ["C_DOC_VER", c.C_DOC_VER], ["C_DOC_TYPE", "0"], ["C_DOC_CNT", String(n || 1)], ["C_DOC_STAN", String(head.stan)], ["FILENAME", fileName(x, { ...head, cnt: n || 1 })]].map(([t, v]) => el(t, v)).join("")}</DOC>`;
		})
		.join("");
	const h = [
		["TIN", head.tin], ["C_DOC", f.head.C_DOC], ["C_DOC_SUB", f.head.C_DOC_SUB], ["C_DOC_VER", f.head.C_DOC_VER], ["C_DOC_TYPE", "0"], ["C_DOC_CNT", cnt], ["C_REG", head.sti.slice(0, 2)], ["C_RAJ", head.sti.slice(2, 4)],
		["PERIOD_MONTH", String(head.periodMonth)], ["PERIOD_TYPE", String(head.periodType)], ["PERIOD_YEAR", String(head.year)], ["C_STI_ORIG", head.sti], ["C_DOC_STAN", String(head.stan)], ["LINKED_DOCS", linked && `<LINKED_DOCS>${linked}</LINKED_DOCS>`],
		["D_FILL", `${d.slice(8, 10)}${d.slice(5, 7)}${d.slice(0, 4)}`], ["SOFTWARE", "Growth contour"],
	].map(([t, v]) => (t === "LINKED_DOCS" && v ? v : el(t, v))).join("");
	const xml =
		'<?xml version="1.0" encoding="windows-1251"?>\n' +
		`<DECLAR xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="${form}.xsd"><DECLARHEAD>${h}</DECLARHEAD><DECLARBODY>${b.xml}</DECLARBODY></DECLAR>`;
	const file = fileName(form, head);
	return { form, problems: [], file, xml };
}

module.exports = { has, formOf, typeOf, decimals, format, valid, body, build };
