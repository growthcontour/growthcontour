/**
 * Правила додаткових полів, спільні для сервера (controllers/fields/types.js) і сторінок:
 *   gcFieldRules.check(cond, values)     — чи виконується умова { mode: "all" | "any", rules: [{ code, op, value }] }; без умови — так
 *   gcFieldRules.maskFormat(mask, text)  — розкласти введене за маскою (9 — цифра, a — літера, * — цифра або літера, решта — як є)
 *   gcFieldRules.maskTest(mask, text)    — чи значення повністю відповідає масці
 * values — { код: значення }: число, рядок, true / false, id варіанта, масив id, гроші { amount, currency }, адреса { text }.
 */
(function (root, make) {
	const api = make();
	if (typeof module === "object" && module.exports) module.exports = api;
	else root.gcFieldRules = api;
})(typeof window === "undefined" ? globalThis : window, function () {
	"use strict";
	const OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "set", "empty"];

	/** Значення для порівняння: рядок або масив рядків; порожнє — "" */
	function plain(v) {
		if (v === null || v === undefined || v === "") return "";
		if (v === true) return "1";
		if (v === false) return "0";
		if (Array.isArray(v)) return v.length ? v.map((x) => (x && typeof x === "object" ? "1" : String(x))) : "";
		if (typeof v === "object") return "amount" in v ? plain(v.amount) : "text" in v ? plain(v.text) : "1";
		return String(v).trim();
	}
	const num = (s) => (/^-?\d+([.,]\d+)?$/.test(s) ? Number(s.replace(",", ".")) : NaN);
	function compare(a, b) {
		const x = num(a);
		const y = num(b);
		if (!isNaN(x) && !isNaN(y)) return x < y ? -1 : x > y ? 1 : 0;
		const p = a.toLowerCase();
		const q = b.toLowerCase();
		return p < q ? -1 : p > q ? 1 : 0;
	}
	function one(rule, values) {
		const v = plain(values[rule.code]);
		if (rule.op === "set") return v !== "";
		if (rule.op === "empty") return v === "";
		const want = plain(rule.value);
		if (Array.isArray(v)) {
			const has = v.includes(String(want));
			return rule.op === "eq" || rule.op === "contains" ? has : rule.op === "ne" ? !has : false;
		}
		if (rule.op === "ne") return v === "" || compare(v, want) !== 0;
		if (v === "") return false;
		if (rule.op === "contains") return v.toLowerCase().includes(want.toLowerCase());
		const c = compare(v, want);
		return { eq: c === 0, gt: c > 0, gte: c >= 0, lt: c < 0, lte: c <= 0 }[rule.op] === true;
	}
	function check(cond, values) {
		const rules = (cond && cond.rules) || [];
		if (!rules.length) return true;
		return cond.mode === "any" ? rules.some((r) => one(r, values)) : rules.every((r) => one(r, values));
	}

	const SLOT = { 9: /\d/, a: /\p{L}/u, "*": /[\p{L}\d]/u };
	function maskFormat(mask, text) {
		const src = [...String(text || "")];
		let out = "";
		let i = 0;
		for (const m of String(mask || "")) {
			if (i >= src.length) break;
			if (!SLOT[m]) {
				out += m;
				if (src[i] === m) i++;
				continue;
			}
			while (i < src.length && !SLOT[m].test(src[i])) i++;
			if (i >= src.length) break;
			out += src[i++];
		}
		return out;
	}
	function maskTest(mask, text) {
		const m = [...String(mask || "")];
		const s = [...String(text || "")];
		return m.length === s.length && m.every((x, i) => (SLOT[x] ? SLOT[x].test(s[i]) : x === s[i]));
	}

	return { OPS, check, plain, maskFormat, maskTest };
});
