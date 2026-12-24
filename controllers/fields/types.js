"use strict";

/**
 * Типи додаткових полів: налаштування, перевірка введеного, значення й текст (без бази — тести types-test.js).
 *
 * Значення за типами (так їх бачать картка, API, автоматизації й формули):
 *   text, textarea, url, email, phone, color, barcode — рядок;  number, percent — число;  boolean — true / false
 *   money — { amount: "10.50", currency: "UAH" };  date — "YYYY-MM-DD";  datetime — "YYYY-MM-DD HH:MM"
 *   select — id варіанта;  multiselect — [id];  link — id запису;  address — { text, lat, lon }
 *   file, image — [{ code, name, size, mime }];  table — [{ колонка: значення }];  formula — число або рядок (рахує сервер)
 * Властивості (custom_fields.settings): default, default_options (id варіантів), min, max, precision, min_length, max_length, mask, pattern, currency, target, multiple,
 *   format (штрихкод), formula, result, suffix, columns, visible / editable (умови), view_groups / edit_groups, scope (вид клієнта, воронка угоди), date_from / date_to, report.
 */
const vm = require("vm");
const { isEmail } = require("../../helpers/security");
const { D } = require("../../helpers/money");
const formula = require("../../helpers/formula");
const rules = require("../../assets/js/custom-fields-rules");

const TYPES = ["text", "textarea", "number", "money", "percent", "date", "datetime", "boolean", "select", "multiselect", "link", "url", "email", "phone", "address", "file", "image", "color", "barcode", "formula", "table"];
const TARGETS = ["client", "order", "lead", "deal", "product", "supplier", "contract", "project", "user"];
const COLUMN_TYPES = ["text", "number", "money", "date", "boolean", "formula"];
const BARCODES = ["any", "gtin", "ean13", "ean8", "digits"];
const TEXT = ["text", "textarea", "url", "email", "phone", "barcode"];
const NUMERIC = ["number", "money", "percent"];
const DEFAULTS = ["text", "textarea", "number", "money", "percent", "url", "email", "phone", "color", "barcode", "boolean", "date", "datetime"];
const MAX_ROWS = 200;
const MAX_FILES = 20;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const LIMIT = D("99999999999999");

const httpErr = (status, message, params) => Object.assign(new Error(message), { status, params });
const isEmpty = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);

/** Типи, між якими можна перейти зі збереженням значень (однакові колонки) */
function groupOf(type) {
	if (TEXT.includes(type)) return "text";
	if (NUMERIC.includes(type)) return "number";
	if (type === "date" || type === "datetime") return "date";
	if (type === "file" || type === "image") return "file";
	return type;
}

/** Рядок → Dec або null, якщо це не число */
function dec(raw) {
	const s = String(raw).replace(/[\s\u00a0\u202f]/g, "").replace(",", ".");
	if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return null;
	const v = D(s.replace(/^\+/, "").replace(/^(-?)\./, "$10.").replace(/\.$/, ""));
	return v.abs().gt(LIMIT) ? null : v;
}
function realDate(s) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
	const d = new Date(s + "T00:00:00Z");
	return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}
/** Регулярний вираз з обмеженням часу: складний вираз не зупинить сервер */
function matches(pattern, text) {
	try {
		return vm.runInNewContext("new RegExp(p, 'u').test(s)", { p: pattern, s: text }, { timeout: 50 }) === true;
	} catch {
		return false;
	}
}
function gtin(s) {
	let sum = 0;
	for (let i = 0; i < s.length - 1; i++) sum += Number(s[s.length - 2 - i]) * (i % 2 === 0 ? 3 : 1);
	return String((10 - (sum % 10)) % 10) === s.slice(-1);
}

/* ═══ Налаштування поля ═══ */

function condition(raw, codes, self) {
	const list = raw && Array.isArray(raw.rules) ? raw.rules.slice(0, 20) : [];
	const out = [];
	for (const r of list) {
		if (!r || !r.code) continue;
		if (r.code === self || !codes.includes(r.code)) throw httpErr(400, "fields.e.rule_field", { code: String(r.code).slice(0, 64) });
		if (!rules.OPS.includes(r.op)) throw httpErr(400, "fields.e.rule");
		out.push({ code: r.code, op: r.op, value: r.op === "set" || r.op === "empty" ? "" : String(r.value ?? "").trim().slice(0, 255) });
	}
	return out.length ? { mode: raw.mode === "any" ? "any" : "all", rules: out } : null;
}
const ids = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => parseInt(x, 10)).filter((x) => x > 0))].slice(0, 100);

function compile(text, known) {
	const src = String(text || "").trim();
	if (!src) throw httpErr(400, "fields.e.formula_empty");
	let c;
	try {
		c = formula.compile(src);
	} catch (e) {
		throw httpErr(400, "fields.e.formula", { error: e.message });
	}
	const bad = c.variables.find((v) => !known.includes(v));
	if (bad) throw httpErr(400, "fields.e.formula_field", { code: bad });
	if (c.params.length || c.functions.some((f) => ["param", "scale_tax", "scale_rate"].includes(f))) throw httpErr(400, "fields.e.formula_param");
	return c;
}

/**
 * Перевірити й очистити налаштування. others — решта полів сутності [{ code, type, settings }] (для умов і формул), scopes — допустимі значення scope.
 */
function normSettings(type, raw, { code, others = [], scopes = [] } = {}) {
	const s = raw && typeof raw === "object" ? raw : {};
	const out = {};
	const codes = others.map((f) => f.code);
	const number = (k) => {
		if (isEmpty(s[k])) return;
		const v = dec(s[k]);
		if (!v) throw httpErr(400, "fields.e.setting_number");
		out[k] = v.toString();
	};
	const int = (k, max) => {
		if (isEmpty(s[k])) return;
		const n = Number(s[k]);
		if (!Number.isInteger(n) || n < 0 || n > max) throw httpErr(400, "fields.e.setting_number");
		out[k] = n;
	};
	if (NUMERIC.includes(type)) {
		number("min");
		number("max");
		if (out.min !== undefined && out.max !== undefined && D(out.min).gt(out.max)) throw httpErr(400, "fields.e.setting_range");
	}
	if (NUMERIC.includes(type) || type === "formula") int("precision", 6);
	if (type === "date" || type === "datetime")
		for (const k of ["min", "max"]) {
			if (isEmpty(s[k])) continue;
			if (!realDate(String(s[k]))) throw httpErr(400, "fields.e.setting_date");
			out[k] = String(s[k]);
		}
	if (["text", "textarea", "phone", "barcode"].includes(type)) {
		int("min_length", 10000);
		int("max_length", 10000);
		if (out.min_length && out.max_length && out.min_length > out.max_length) throw httpErr(400, "fields.e.setting_range");
		if (!isEmpty(s.pattern)) {
			const p = String(s.pattern).slice(0, 255);
			try {
				new RegExp(p, "u");
			} catch {
				throw httpErr(400, "fields.e.pattern");
			}
			out.pattern = p;
		}
	}
	if (["text", "phone", "barcode"].includes(type) && !isEmpty(s.mask)) out.mask = String(s.mask).slice(0, 64);
	if (type === "money") {
		out.currency = String(s.currency || "").trim().toUpperCase();
		if (!/^[A-Z]{3}$/.test(out.currency)) throw httpErr(400, "fields.e.currency");
	}
	if (type === "link") {
		if (!TARGETS.includes(s.target)) throw httpErr(400, "fields.e.target");
		out.target = s.target;
	}
	if (type === "file" || type === "image") out.multiple = s.multiple === true || s.multiple === 1 || s.multiple === "1";
	if (type === "barcode") out.format = BARCODES.includes(s.format) ? s.format : "any";
	if (type === "formula") {
		const vars = others.filter((f) => !["file", "image"].includes(f.type)).map((f) => f.code);
		compile(s.formula, vars);
		out.formula = String(s.formula).trim();
		out.result = s.result === "text" ? "text" : "number";
		if (!isEmpty(s.suffix)) out.suffix = String(s.suffix).trim().slice(0, 16);
		order([...others.filter((f) => f.type === "formula"), { code, type, settings: out }]);
	}
	if (type === "table") {
		const seen = new Set();
		out.columns = (Array.isArray(s.columns) ? s.columns : []).slice(0, 20).map((c) => {
			const cc = String((c && c.code) || "").trim().toLowerCase();
			if (!CODE_RE.test(cc)) throw httpErr(400, "fields.e.code");
			if (seen.has(cc)) throw httpErr(400, "fields.e.code_taken", { code: cc });
			seen.add(cc);
			if (!COLUMN_TYPES.includes(c.type)) throw httpErr(400, "fields.e.type");
			const i18n = Object.fromEntries(
				Object.entries((c.i18n && typeof c.i18n === "object" && c.i18n) || {})
					.filter(([l, v]) => /^\d+$/.test(l) && String(v || "").trim())
					.map(([l, v]) => [l, String(v).trim().slice(0, 100)])
			);
			if (!Object.keys(i18n).length) throw httpErr(400, "fields.e.column_name", { code: cc });
			return { code: cc, type: c.type, i18n, required: !!c.required && c.type !== "formula", ...(c.type === "formula" ? { formula: String(c.formula || "").trim() } : {}) };
		});
		if (!out.columns.length) throw httpErr(400, "fields.e.columns");
		// Формула рядка бачить лише колонки ліворуч: циклів бути не може
		out.columns.forEach((c, i) => c.type === "formula" && compile(c.formula, out.columns.slice(0, i).map((x) => x.code)));
	}
	if (!isEmpty(s.scope)) {
		if (!scopes.includes(String(s.scope))) throw httpErr(400, "fields.e.scope");
		out.scope = String(s.scope);
	}
	const vis = condition(s.visible, codes, code);
	if (vis) out.visible = vis;
	const edit = type === "formula" ? null : condition(s.editable, codes, code);
	if (edit) out.editable = edit;
	for (const k of ["view_groups", "edit_groups"]) if (ids(s[k]).length) out[k] = ids(s[k]);
	for (const k of ["date_from", "date_to"]) {
		if (isEmpty(s[k])) continue;
		if (!realDate(String(s[k]))) throw httpErr(400, "fields.e.setting_date");
		out[k] = String(s[k]);
	}
	if (out.date_from && out.date_to && out.date_from > out.date_to) throw httpErr(400, "fields.e.setting_range");
	// Значення за замовчуванням: картка пропонує його, поки поле порожнє. Для списків — варіанти з позначкою (fields.saveDef)
	if (!isEmpty(s.default) && DEFAULTS.includes(type)) {
		const v = String(s.default).trim().slice(0, 1000);
		if (type === "boolean") out.default = v === "1" ? "1" : "0";
		else if (type === "date" || type === "datetime") {
			if (v !== "today") throw httpErr(400, "fields.e.setting_date");
			out.default = v;
		} else {
			parse({ type, name: code, settings: out, options: [] }, v);
			out.default = v;
		}
	}
	if (s.report === true || s.report === 1 || s.report === "1") out.report = true;
	return out;
}

/** Формули в порядку обчислення; цикл — помилка */
function order(list) {
	const by = new Map(list.map((f) => [f.code, f]));
	const state = new Map();
	const out = [];
	const visit = (f) => {
		if (state.get(f.code) === 2) return;
		if (state.get(f.code) === 1) throw httpErr(400, "fields.e.formula_cycle", { code: f.code });
		state.set(f.code, 1);
		for (const v of formula.compile(f.settings.formula).variables) if (by.has(v)) visit(by.get(v));
		state.set(f.code, 2);
		out.push(f);
	};
	list.forEach(visit);
	return out;
}

/* ═══ Введене → значення ═══ */

function numeric(f, raw) {
	const st = f.settings || {};
	const v = dec(raw);
	if (!v) throw httpErr(400, "fields.e.number", { name: f.name });
	if (st.min !== undefined && v.lt(st.min)) throw httpErr(400, "fields.e.min", { name: f.name, min: st.min });
	if (st.max !== undefined && v.gt(st.max)) throw httpErr(400, "fields.e.max", { name: f.name, max: st.max });
	return v.round(st.precision ?? (f.type === "money" ? 2 : 6));
}
function text(f, raw, max) {
	const st = f.settings || {};
	const s = String(raw).trim();
	if (s.length > (st.max_length || max)) throw httpErr(400, "fields.e.max_length", { name: f.name, max: st.max_length || max });
	if (st.min_length && s.length < st.min_length) throw httpErr(400, "fields.e.min_length", { name: f.name, min: st.min_length });
	if (st.mask && !rules.maskTest(st.mask, s)) throw httpErr(400, "fields.e.mask", { name: f.name, mask: st.mask });
	if (st.pattern && !matches(st.pattern, s)) throw httpErr(400, "fields.e.format", { name: f.name });
	return s;
}
function dateIn(f, s) {
	const st = f.settings || {};
	if (!realDate(s)) throw httpErr(400, "fields.e.date", { name: f.name });
	if (st.min && s < st.min) throw httpErr(400, "fields.e.min", { name: f.name, min: st.min });
	if (st.max && s > st.max) throw httpErr(400, "fields.e.max", { name: f.name, max: st.max });
	return s;
}
const truthy = (raw) => raw === true || raw === 1 || raw === "1" || raw === "true";

/** Введене користувачем або API → значення (null — порожньо). Формули й записи посилань тут не перевіряються */
function parse(f, raw) {
	if (isEmpty(raw) || (typeof raw === "string" && !raw.trim())) return null;
	const s = typeof raw === "object" ? "" : String(raw).trim();
	switch (f.type) {
		case "number":
		case "percent":
			return Number(numeric(f, raw).toString());
		case "money": {
			const o = raw && typeof raw === "object" ? raw : { amount: raw };
			if (isEmpty(o.amount)) return null;
			const currency = String(o.currency || f.settings.currency).trim().toUpperCase();
			if (!/^[A-Z]{3}$/.test(currency)) throw httpErr(400, "fields.e.currency");
			return { amount: numeric(f, o.amount).toFixed(f.settings.precision ?? 2), currency };
		}
		case "date":
			return dateIn(f, s);
		case "datetime": {
			const m = /^(\d{4}-\d{2}-\d{2})[T ](([01]\d|2[0-3]):[0-5]\d)/.exec(s);
			if (!m) throw httpErr(400, "fields.e.datetime", { name: f.name });
			return `${dateIn(f, m[1])} ${m[2]}`;
		}
		case "boolean":
			return truthy(raw);
		case "select": {
			const id = parseInt(raw, 10);
			if (!f.options.some((o) => o.id === id)) throw httpErr(400, "fields.e.option", { name: f.name });
			return id;
		}
		case "multiselect": {
			const list = ids(Array.isArray(raw) ? raw : [raw]).filter((id) => f.options.some((o) => o.id === id));
			return list.length ? list : null;
		}
		case "link": {
			const id = parseInt(raw, 10);
			if (!(id > 0)) throw httpErr(400, "fields.e.link", { name: f.name });
			return id;
		}
		case "email":
			if (!isEmail(s)) throw httpErr(400, "fields.e.email", { name: f.name });
			return s.toLowerCase().slice(0, 255);
		case "url":
			if (!/^https?:\/\/\S+$/i.test(s)) throw httpErr(400, "fields.e.url", { name: f.name });
			return s.slice(0, 2000);
		case "color":
			if (!/^#[0-9a-f]{6}$/i.test(s)) throw httpErr(400, "fields.e.color", { name: f.name });
			return s.toLowerCase();
		case "barcode": {
			const v = text(f, raw, 128);
			const fmt = f.settings.format;
			const ok = fmt === "any" || (/^\d+$/.test(v) && (fmt === "digits" || (({ ean13: [13], ean8: [8], gtin: [8, 12, 13, 14] })[fmt].includes(v.length) && gtin(v))));
			if (!ok) throw httpErr(400, "fields.e.barcode", { name: f.name });
			return v;
		}
		case "address": {
			const o = raw && typeof raw === "object" ? raw : { text: raw };
			const t = String(o.text || "").trim().slice(0, 1000);
			const point = !isEmpty(o.lat) || !isEmpty(o.lon);
			const lat = point ? dec(o.lat ?? "") : null;
			const lon = point ? dec(o.lon ?? "") : null;
			if (point && (!lat || !lon || lat.abs().gt(90) || lon.abs().gt(180))) throw httpErr(400, "fields.e.point", { name: f.name });
			if (!t && !point) return null;
			return { text: t, lat: lat ? Number(lat.round(6).toString()) : null, lon: lon ? Number(lon.round(6).toString()) : null };
		}
		case "file":
		case "image": {
			const list = [...new Set((Array.isArray(raw) ? raw : [raw]).map((x) => String((x && x.code) || x)))];
			if (list.some((c) => !/^[0-9a-f]{32}$/.test(c))) throw httpErr(400, "fields.e.file", { name: f.name });
			if (list.length > (f.settings.multiple ? MAX_FILES : 1)) throw httpErr(400, "fields.e.files_max", { name: f.name, max: f.settings.multiple ? MAX_FILES : 1 });
			return list.map((code) => ({ code }));
		}
		case "table":
			return tableIn(f, raw);
		case "formula":
			return null;
		case "textarea":
			return text(f, raw, 10000);
		default:
			return text(f, raw, 1000);
	}
}

function tableIn(f, raw) {
	if (!Array.isArray(raw)) throw httpErr(400, "fields.e.table", { name: f.name });
	if (raw.length > MAX_ROWS) throw httpErr(400, "fields.e.rows_max", { name: f.name, max: MAX_ROWS });
	const cols = f.settings.columns.filter((c) => c.type !== "formula");
	const out = [];
	for (const r of raw) {
		const row = {};
		for (const c of cols) {
			const v = r && typeof r === "object" ? r[c.code] : null;
			if (isEmpty(v) || (typeof v === "string" && !v.trim())) continue;
			const cf = { name: `${f.name}: ${c.name || c.code}`, type: c.type, settings: {}, options: [] };
			// Гроші в таблиці — сума у валюті запису, без окремої валюти в комірці
			row[c.code] = c.type === "money" ? numeric(cf, v).toFixed(2) : c.type === "text" ? String(v).trim().slice(0, 1000) : parse(cf, v);
		}
		if (!Object.values(row).some((v) => v !== false)) continue;
		for (const c of cols) if (c.required && isEmpty(row[c.code])) throw httpErr(400, "fields.e.required", { name: `${f.name}: ${c.name || c.code}` });
		out.push(row);
	}
	return out.length ? out : null;
}

/* ═══ Значення ↔ рядок таблиці custom_fields_values ═══ */

const parseJson = (x) => {
	if (x == null || typeof x !== "string") return x;
	try {
		return JSON.parse(x);
	} catch {
		return null;
	}
};
const ymd = (d) => {
	if (!d) return null;
	if (typeof d === "string") return d.slice(0, 10);
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

function toRow(f, v) {
	const row = { value_text: null, value_number: null, value_date: null, id_option: null, value_json: null };
	switch (f.type) {
		case "number":
		case "percent":
		case "link":
			row.value_number = v;
			break;
		case "money":
			row.value_number = v.amount;
			row.value_text = v.currency;
			break;
		case "boolean":
			row.value_number = v ? 1 : 0;
			break;
		case "date":
			row.value_date = v;
			break;
		case "datetime":
			row.value_date = v.slice(0, 10);
			row.value_text = v;
			break;
		case "select":
			row.id_option = v;
			break;
		case "address":
			row.value_text = v.text || null;
			row.value_json = JSON.stringify({ lat: v.lat, lon: v.lon });
			break;
		case "multiselect":
		case "file":
		case "image":
		case "table":
			row.value_json = JSON.stringify(v);
			break;
		case "formula":
			if (f.settings.result === "text") row.value_text = v;
			else row.value_number = v;
			break;
		default:
			row.value_text = v;
	}
	return row;
}

function valueOf(f, v) {
	const st = f.settings || {};
	const n = v.value_number;
	switch (f.type) {
		case "number":
		case "percent":
		case "link":
			return n != null ? Number(n) : null;
		case "money":
			return n != null ? { amount: D(String(n)).toFixed(st.precision ?? 2), currency: /^[A-Z]{3}$/.test(v.value_text || "") ? v.value_text : st.currency || "" } : null;
		case "date":
			return ymd(v.value_date);
		case "datetime":
			return v.value_text && /^\d{4}-\d{2}-\d{2} /.test(v.value_text) ? v.value_text : v.value_date ? `${ymd(v.value_date)} 00:00` : null;
		case "boolean":
			return n != null ? Number(n) === 1 : null;
		case "select":
			return v.id_option ? Number(v.id_option) : null;
		case "multiselect":
		case "file":
		case "image":
			return parseJson(v.value_json) || [];
		case "table":
			// Колонки-формули вже пораховані під час збереження (computeRows)
			return parseJson(v.value_json) || [];
		case "address": {
			const p = parseJson(v.value_json) || {};
			return v.value_text || p.lat != null ? { text: v.value_text || "", lat: p.lat ?? null, lon: p.lon ?? null } : null;
		}
		case "formula":
			return st.result === "text" ? v.value_text || null : n != null ? Number(n) : null;
		default:
			return v.value_text || null;
	}
}

/** Текст значення. yesNo — ["Так", "Ні"]; links — Map "сутність:id" → назва */
function textOf(f, v, yesNo, links) {
	if (isEmpty(v)) return null;
	const st = f.settings || {};
	switch (f.type) {
		case "boolean":
			return v ? yesNo[0] : yesNo[1];
		case "select":
			return (f.options.find((o) => o.id === v) || {}).name || null;
		case "multiselect":
			return f.options.filter((o) => v.includes(o.id)).map((o) => o.name).join(", ") || null;
		case "money":
			return `${v.amount} ${v.currency}`.trim();
		case "percent":
			return `${st.precision != null ? D(String(v)).toFixed(st.precision) : v} %`;
		case "number":
			return st.precision != null ? D(String(v)).toFixed(st.precision) : String(v);
		case "link":
			return (links && links.get(`${st.target}:${v}`)) || `#${v}`;
		case "address":
			return v.text || `${v.lat}, ${v.lon}`;
		case "file":
		case "image":
			return v.map((x) => x.name || x.code).join(", ");
		case "formula":
			return `${st.result !== "text" && st.precision != null ? D(String(v)).toFixed(st.precision) : v}${st.suffix ? " " + st.suffix : ""}`;
		case "table":
			return v.map((r) => st.columns.map((c) => (r[c.code] === true ? yesNo[0] : r[c.code] === false ? yesNo[1] : r[c.code])).filter((x) => !isEmpty(x)).join(" · ")).join("; ");
		default:
			return String(v);
	}
}

/* ═══ Формули ═══ */

/** Значення поля для формули: порожнє число — 0, порожній текст — "" */
function forFormula(f, v) {
	switch (f.type) {
		case "number":
		case "percent":
		case "link":
			return isEmpty(v) ? "0" : String(v);
		case "money":
			return v ? v.amount : "0";
		case "boolean":
			return !!v;
		case "select":
		case "multiselect":
			return textOf(f, v, ["", ""]) || "";
		case "address":
			return v ? v.text : "";
		case "formula":
			return isEmpty(v) ? (f.settings.result === "text" ? "" : "0") : f.settings.result === "text" ? v : D(String(v));
		case "table": {
			const rows = v || [];
			const o = { count: D(rows.length) };
			for (const c of f.settings.columns) o[c.code] = rows.map((r) => cell(c, r[c.code]));
			return o;
		}
		default:
			return isEmpty(v) ? "" : String(v);
	}
}
const cell = (c, v) => (["number", "money", "formula"].includes(c.type) ? D(isEmpty(v) || !dec(v) ? "0" : String(v)) : c.type === "boolean" ? !!v : isEmpty(v) ? "" : String(v));

/** Число з рядка-числа стає Dec, щоб "+" додавав, а не склеював */
const ctxOf = (f, v) => {
	const x = forFormula(f, v);
	return ["number", "percent", "link", "money"].includes(f.type) ? D(x) : x;
};

async function run(src, ctx, result, precision) {
	try {
		const r = formula.toJson(await formula.evaluate(formula.compile(src), ctx, { date: new Date().toISOString().slice(0, 10) }));
		if (isEmpty(r) || typeof r === "object") return null;
		if (result === "text") return String(r).slice(0, 1000);
		const v = dec(r === true ? 1 : r === false ? 0 : r);
		return v ? Number(v.round(precision).toString()) : null;
	} catch (e) {
		// Ділення на нуль чи невідповідний тип у конкретному записі — поле лишається порожнім
		if (e instanceof formula.FormulaError) return null;
		throw e;
	}
}

/** Дорахувати колонки-формули таблиці */
async function computeRows(f, rows) {
	if (!rows) return rows;
	const cols = f.settings.columns;
	if (!cols.some((c) => c.type === "formula")) return rows;
	const out = [];
	for (const r of rows) {
		const row = { ...r };
		for (const c of cols) if (c.type === "formula") row[c.code] = await run(c.formula, Object.fromEntries(cols.slice(0, cols.indexOf(c)).map((x) => [x.code, cell(x, row[x.code])])), "number", 6);
		out.push(row);
	}
	return out;
}

/** Порахувати всі формули запису: values { код: значення } доповнюється на місці */
async function compute(fields, values) {
	const by = new Map(fields.map((f) => [f.code, f]));
	for (const f of order(fields.filter((x) => x.type === "formula"))) {
		const vars = formula.compile(f.settings.formula).variables.filter((v) => by.has(v));
		// Жодного заповненого поля — і результату немає
		if (vars.length && vars.every((v) => isEmpty(values[v]))) {
			values[f.code] = null;
			continue;
		}
		values[f.code] = await run(f.settings.formula, Object.fromEntries(vars.map((v) => [v, ctxOf(by.get(v), values[v])])), f.settings.result, f.settings.precision ?? 6);
	}
	return values;
}

/* ═══ Видимість ═══ */

const visible = (f, values) => rules.check((f.settings || {}).visible, values);
const editable = (f, values) => f.type !== "formula" && rules.check((f.settings || {}).editable, values);
/** Чи діє поле на дату */
const inPeriod = (f, day) => (!f.settings.date_from || f.settings.date_from <= day) && (!f.settings.date_to || f.settings.date_to >= day);

module.exports = {
	TYPES, TARGETS, COLUMN_TYPES, BARCODES, NUMERIC, CODE_RE, MAX_FILES, isEmpty, groupOf, normSettings, order, parse, toRow, valueOf, textOf, computeRows, compute, visible, editable, inPeriod, parseJson, httpErr,
};
