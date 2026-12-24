"use strict";
/**
 * Єдине ядро перевірки вхідних даних (ajv).
 *
 *   const { validate, s } = require("../../validator/core");
 *   router.post("/:id/edit", validate({ params: s.idParams, body: { type: "object", properties: {...}, required: [...] } }), handler);
 *
 * - Один екземпляр Ajv на процес, схеми компілюються один раз (кеш за об'єктом схеми).
 * - body / query / params перевіряються окремо; невідомі поля тихо прибираються (removeAdditional: "all"
 *   лише там, де схема має additionalProperties: false), рядкові числа приводяться до чисел (coerceTypes).
 * - Помилка в body / query → 400 { status: "error", code: "validation", message, errors: [{ path, rule }] }.
 *   Невідповідні параметри шляху (:id не число) → next("route"): маршрут не збігся, як з router.param.
 *   Текст повідомлення — з локалі (validation.invalid), подробиці — машинні, без тексту з даних користувача.
 * - Схема маршруту реєструється (registry): видно, які маршрути ще без схем.
 */
const Ajv = require("ajv");
const addFormats = require("ajv-formats");

const ajv = new Ajv({
	allErrors: false, // перша помилка — досить для відповіді й дешевше на великих тілах
	coerceTypes: "array", // "5" → 5, "a" → ["a"] там, де схема чекає масив
	useDefaults: true,
	removeAdditional: true, // лише для схем з additionalProperties: false
	strict: false,
	ownProperties: true, // перевіряються лише власні поля, не з прототипу
});
addFormats(ajv);

const cache = new WeakMap();
function compile(schema) {
	let fn = cache.get(schema);
	if (!fn) {
		fn = ajv.compile(schema);
		cache.set(schema, fn);
	}
	return fn;
}

/* ─── Готові частини схем ─── */
const s = {
	id: { type: "integer", minimum: 1, maximum: 4294967295 },
	idOrZero: { type: "integer", minimum: 0, maximum: 4294967295 },
	bool01: { type: "integer", enum: [0, 1] },
	str: (max = 255, min = 0) => ({ type: "string", minLength: min, maxLength: max }),
	strOrNull: (max = 255) => ({ type: ["string", "null"], maxLength: max }),
	code: (max = 64) => ({ type: "string", minLength: 1, maxLength: max, pattern: "^[A-Za-z0-9_.-]+$" }),
	email: { type: "string", maxLength: 254, format: "email" },
	url: { type: "string", maxLength: 2000, pattern: "^https?://" },
	date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
	datetime: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}(:\\d{2})?(\\.\\d+)?(Z|[+-]\\d{2}:?\\d{2})?$" },
	money: { type: "number", minimum: -1e12, maximum: 1e12 },
	ids: (max = 1000) => ({ type: "array", maxItems: max, uniqueItems: false, items: { type: "integer", minimum: 1, maximum: 4294967295 } }),
	/** params: { id } */
	idParams: { type: "object", properties: { id: { type: "integer", minimum: 1, maximum: 4294967295 } }, required: ["id"] },
	/** Типові параметри списків */
	listQuery: {
		type: "object",
		properties: {
			page: { type: "integer", minimum: 1, maximum: 100000, default: 1 },
			limit: { type: "integer", minimum: 1, maximum: 500, default: 50 },
			size: { type: "integer", minimum: 1, maximum: 500 },
			q: { type: "string", maxLength: 255 },
			search: { type: "string", maxLength: 255 },
			sort: { type: "string", maxLength: 64, pattern: "^[A-Za-z0-9_.-]*$" },
			order: { type: "string", enum: ["asc", "desc", "ASC", "DESC"] },
			dir: { type: "string", enum: ["asc", "desc", "ASC", "DESC"] },
		},
	},
	empty: { type: "object", maxProperties: 0 },
	any: { type: "object" },
};

/**
 * Короткий запис схем для маршрутів: F("name:str128 id_type:id is_primary:bool tags:ids", ["name"])
 *   id    — ціле ≥ 1;            uint — ціле ≥ 0;       int — ціле;         num — число
 *   bool  — true/false, 0/1, "0"/"1", "true"/"false", "on"
 *   strN  — рядок до N символів (str — до 255);  txtN — те саме, але дозволено null
 *   date  — РРРР-ММ-ДД або "";   dt — дата й час або ""
 *   ids   — масив id (до 1000);  strs — масив рядків (до 1000 × 255);  arr — масив до 1000 будь-яких значень
 *   obj   — об'єкт (вміст перевіряє контролер);  any — будь-яке значення
 * Суфікс "?" дозволяє null: "id_manager:id?" (для id — ще й 0 як "не вибрано"). Невідомі поля відкидаються.
 */
const BOOL = { type: ["boolean", "integer", "string", "null"], enum: [true, false, 0, 1, "0", "1", "true", "false", "on", "", null] };
function T(t) {
	const nullable = t.endsWith("?");
	if (nullable) t = t.slice(0, -1);
	let r;
	let m;
	// "id?" — необов'язковий зв'язок: null, "" або 0 означають "не вибрано"
	if (t === "id") r = { type: "integer", minimum: nullable ? 0 : 1, maximum: 4294967295 };
	else if (t === "uint") r = { type: "integer", minimum: 0, maximum: 4294967295 };
	else if (t === "int") r = { type: "integer", minimum: -2147483648, maximum: 4294967295 };
	else if (t === "num") r = { type: "number", minimum: -1e15, maximum: 1e15 };
	else if (t === "bool") return BOOL;
	else if ((m = /^(str|txt)(\d*)$/.exec(t))) r = { type: m[1] === "txt" ? ["string", "null"] : "string", maxLength: m[2] ? Number(m[2]) : 255 };
	else if (t === "date") r = { type: "string", maxLength: 10, pattern: "^(\\d{4}-\\d{2}-\\d{2})?$" };
	else if (t === "dt") r = { type: "string", maxLength: 40, pattern: "^(\\d{4}-\\d{2}-\\d{2}([T ]\\d{2}:\\d{2}(:\\d{2})?(\\.\\d+)?(Z|[+-]\\d{2}:?\\d{2})?)?)?$" };
	else if (t === "ids") r = { type: "array", maxItems: 1000, items: { type: "integer", minimum: 1, maximum: 4294967295 } };
	else if (t === "strs") r = { type: "array", maxItems: 1000, items: { type: ["string", "number"], maxLength: 255 } };
	else if (t === "arr") r = { type: "array", maxItems: 1000 };
	else if (t === "obj") r = { type: "object", maxProperties: 1000 };
	else if (t === "any") return {};
	else throw new Error("validator/core: unknown type " + t);
	if (nullable) r = { anyOf: [r, { type: "null" }] };
	return r;
}
function F(spec, required = [], extra = {}) {
	const properties = {};
	for (const part of String(spec).trim().split(/\s+/).filter(Boolean)) {
		const [name, type = "str"] = part.split(":");
		properties[name] = T(type);
	}
	return { type: "object", properties: { ...properties, ...extra }, required, additionalProperties: false };
}
/** Параметри шляху — усі цілі id: params("id cp") */
function params(names) {
	const list = String(names).trim().split(/\s+/);
	return { type: "object", properties: Object.fromEntries(list.map((n) => [n, T("id")])), required: list };
}
/** Повна схема маршруту: R("id sub", "name:str value:str500", ["name"]) */
function R(paramNames, bodySpec, required, extra) {
	const out = {};
	if (paramNames) out.params = params(paramNames);
	if (bodySpec !== undefined && bodySpec !== null) out.body = F(bodySpec, required, extra);
	return out;
}

function firstError(errors) {
	const e = (errors || [])[0] || {};
	let path = e.instancePath || "";
	if (e.keyword === "required" && e.params) path += "/" + e.params.missingProperty;
	return { path: path.slice(0, 200), rule: e.keyword || "invalid" };
}

/**
 * Форми й поля <input> шлють порожній рядок замість відсутнього числа ("id": "", "rate": "").
 * Ajv не перетворює "" на число, тому для властивостей, де схема чекає лише число, "" → null
 * (далі coerceTypes робить з null 0, а default/required працюють як звичайно). Рядкові поля не змінюються.
 */
function numericOnly(sch) {
	if (!sch || typeof sch !== "object") return false;
	const t = Array.isArray(sch.type) ? sch.type : sch.type ? [sch.type] : [];
	return t.length > 0 && t.every((x) => x === "integer" || x === "number" || x === "null");
}
function blankToNull(sch, data, depth = 0) {
	if (!sch || !data || typeof data !== "object" || Array.isArray(data) || depth > 5) return;
	const props = sch.properties || {};
	for (const k of Object.keys(props)) {
		if (!Object.prototype.hasOwnProperty.call(data, k)) continue;
		if (data[k] === "" && numericOnly(props[k])) data[k] = null;
		else if (data[k] && typeof data[k] === "object") blankToNull(props[k], data[k], depth + 1);
	}
}

/* ─── Реєстр (для звіту покриття) ─── */
const registry = new Set();

/**
 * Middleware перевірки. parts: { params?, query?, body? } — JSON-схеми.
 * Express 5: req.query — геттер, тому перевірене значення кладемо в req.validQuery і підміняємо властивість.
 */
function validate(parts = {}) {
	const checks = [];
	for (const key of ["params", "query", "body"]) {
		if (parts[key]) checks.push([key, compile(parts[key])]);
	}
	const mw = function validateRequest(req, res, next) {
		for (const [key, fn] of checks) {
			let data = req[key];
			if (key === "body" && (data === undefined || data === null)) data = {};
			if (key === "query" || key === "params") data = { ...data };
			blankToNull(parts[key], data);
			if (!fn(data)) {
				// Параметри шляху не підходять (/deals/board/ проти /deals/:id) — маршрут просто не збігся, далі шукає Express
				if (key === "params") return next("route");
				return res.status(400).json({
					status: "error",
					code: "validation",
					message: typeof req.__ === "function" ? req.__("validation.invalid") : "Invalid request",
					errors: [{ in: key, ...firstError(fn.errors) }],
				});
			}
			if (key === "query") {
				req.validQuery = data;
				Object.defineProperty(req, "query", { value: data, writable: true, configurable: true, enumerable: true });
			} else req[key] = data;
		}
		next();
	};
	mw.__schema = parts;
	registry.add(mw);
	return mw;
}

/** Перевірка без middleware (для контролерів, черг, модулів). Повертає { ok, data, error }. */
function check(schema, data) {
	const fn = compile(schema);
	const copy = data && typeof data === "object" ? structuredClone(data) : data;
	blankToNull(schema, copy);
	return fn(copy) ? { ok: true, data: copy } : { ok: false, error: firstError(fn.errors) };
}

module.exports = { ajv, compile, validate, check, s, F, T, R, params, registry };
