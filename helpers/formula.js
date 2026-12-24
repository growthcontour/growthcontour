"use strict";

/**
 * Рушій формул (етап L1 обліку) — безпечний інтерпретатор виразів з точною десятковою арифметикою (helpers/money.js).
 * Використовують податки, зарплата, амортизація, правила проведення і форми звітів пакетів країн.
 *
 *   const formula = require("helpers/formula");
 *   const c = formula.compile("round(base * param('VAT_RATE') / 100, 2)");   // перевірка синтаксису, кеш
 *   c.variables → ["base"], c.params → ["VAT_RATE"], c.functions → ["round", "param"]
 *   await formula.evaluate(c, { base: "1000.00" }, { param: async (code, date) => "20", date: "2026-01-01" })   → Dec 200.00
 *
 * Мова:
 *   числа 12, 0.5, 1e3; рядки 'текст' або "текст" (\' \" \\ \n); true, false, null;
 *   змінні a, order.total, lines (з контексту: лише власні властивості об'єктів, без прототипів);
 *   + - * / % ^ (ступінь — ціле 0..64), порівняння == != < <= > >=, логіка and or not (&& || !), умова a ? b : c;
 *   + з рядком — склеювання; рядки дат "YYYY-MM-DD" порівнюються як дати.
 * Функції: round(x, dp = 0, mode = "half_up"), floor, ceil, trunc(x, dp = 0), abs, min, max, sum, avg, count,
 *   if(c, a, b) і coalesce(...) — ліниві, percent(x, p) = x × p / 100, divide(a, b, dp = 10), number, text, len,
 *   date("YYYY-MM-DD") або date(y, m, d), today(), year, month, day, add_days, add_months, eomonth, days_between,
 *   param(code, date = дата контексту), scale_tax(code | шкала, сума) — прогресивна шкала, scale_rate(code | шкала, сума).
 * Шкала — масив [{ from, rate, fixed? }] за зростанням from: scale_tax = Σ (частина суми в межах щабля × rate / 100) + fixed
 *   щабля, у який потрапила сума (fixed — фіксована сума, напр. мінімальний податок); scale_rate — rate щабля суми.
 * Обмеження: вираз до 4000 символів, вкладеність 64, 100 000 кроків, 200 викликів param() — захист від зациклення і DoS.
 * Помилки — FormulaError { code, pos, message }: syntax, unknown_function, unknown_variable, type, division_by_zero,
 *   param_not_found, argument, limit.
 */
const money = require("./money");
const { D, Dec } = money;

const MAX_LEN = 4000;
const MAX_DEPTH = 64;
const MAX_STEPS = 100000;
const MAX_PARAMS = 200;
const DIV_DP = 10;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BAD_KEYS = new Set(["__proto__", "prototype", "constructor"]);

class FormulaError extends Error {
	constructor(code, message, pos = null) {
		super(message);
		this.name = "FormulaError";
		this.code = code;
		this.pos = pos;
	}
}
const fail = (code, message, pos) => {
	throw new FormulaError(code, message, pos);
};

/* ═══ Лексер ═══ */
const OPS = ["==", "!=", "<=", ">=", "&&", "||", "+", "-", "*", "/", "%", "^", "<", ">", "!", "?", ":", "(", ")", ","];
function tokenize(src) {
	const out = [];
	let i = 0;
	while (i < src.length) {
		const ch = src[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		const start = i;
		if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] || ""))) {
			const m = /^(\d*\.?\d+|\d+\.)([eE][+-]?\d+)?/.exec(src.slice(i));
			out.push({ t: "num", v: m[0], pos: start });
			i += m[0].length;
			continue;
		}
		if (ch === "'" || ch === '"') {
			let s = "";
			i++;
			while (i < src.length && src[i] !== ch) {
				if (src[i] === "\\") {
					const n = src[i + 1];
					s += n === "n" ? "\n" : n === "t" ? "\t" : n;
					i += 2;
				} else s += src[i++];
			}
			if (src[i] !== ch) fail("syntax", "Unterminated string", start);
			i++;
			out.push({ t: "str", v: s, pos: start });
			continue;
		}
		if (/[A-Za-z_\u0080-￿]/.test(ch)) {
			const m = /^[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*(\.[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)*/.exec(src.slice(i));
			const w = m[0];
			i += w.length;
			const lw = w.toLowerCase();
			if (lw === "true" || lw === "false") out.push({ t: "bool", v: lw === "true", pos: start });
			else if (lw === "null") out.push({ t: "null", pos: start });
			else if (lw === "and") out.push({ t: "op", v: "&&", pos: start });
			else if (lw === "or") out.push({ t: "op", v: "||", pos: start });
			else if (lw === "not") out.push({ t: "op", v: "!", pos: start });
			else out.push({ t: "id", v: w, pos: start });
			continue;
		}
		const op = OPS.find((o) => src.startsWith(o, i));
		if (!op) fail("syntax", `Unexpected character "${ch}"`, i);
		out.push({ t: "op", v: op, pos: start });
		i += op.length;
	}
	out.push({ t: "end", pos: src.length });
	return out;
}

/* ═══ Парсер (рекурсивний спуск) ═══ */
function parse(src) {
	const toks = tokenize(src);
	let p = 0;
	let depth = 0;
	const peek = () => toks[p];
	const isOp = (v) => toks[p].t === "op" && toks[p].v === v;
	const expect = (v) => {
		if (!isOp(v)) fail("syntax", `Expected "${v}"`, toks[p].pos);
		p++;
	};
	const enter = () => {
		if (++depth > MAX_DEPTH) fail("limit", "Expression is nested too deeply", toks[p].pos);
	};
	function ternary() {
		enter();
		const c = or();
		let r = c;
		if (isOp("?")) {
			const pos = toks[p].pos;
			p++;
			const a = ternary();
			expect(":");
			const b = ternary();
			r = { k: "if", c, a, b, pos };
		}
		depth--;
		return r;
	}
	const binary = (next, ops) => () => {
		let l = next();
		while (toks[p].t === "op" && ops.includes(toks[p].v)) {
			const t = toks[p++];
			l = { k: "bin", op: t.v, l, r: next(), pos: t.pos };
		}
		return l;
	};
	function unary() {
		if (isOp("-") || isOp("+") || isOp("!")) {
			const t = toks[p++];
			enter();
			const r = { k: "un", op: t.v, e: unary(), pos: t.pos };
			depth--;
			return r;
		}
		return power();
	}
	function power() {
		const l = primary();
		if (isOp("^")) {
			const t = toks[p++];
			return { k: "bin", op: "^", l, r: unary(), pos: t.pos };
		}
		return l;
	}
	function primary() {
		const t = peek();
		if (t.t === "num") return p++, { k: "num", v: D(t.v), pos: t.pos };
		if (t.t === "str") return p++, { k: "str", v: t.v, pos: t.pos };
		if (t.t === "bool") return p++, { k: "lit", v: t.v, pos: t.pos };
		if (t.t === "null") return p++, { k: "lit", v: null, pos: t.pos };
		if (t.t === "id") {
			p++;
			if (isOp("(")) {
				p++;
				const args = [];
				if (!isOp(")")) {
					do args.push(ternary());
					while (isOp(",") && ++p);
				}
				expect(")");
				const name = t.v.toLowerCase();
				if (!FUNCS[name]) fail("unknown_function", `Unknown function "${t.v}"`, t.pos);
				const [minA, maxA] = FUNCS[name].arity;
				if (args.length < minA || args.length > maxA) fail("argument", `Wrong number of arguments for "${t.v}"`, t.pos);
				return { k: "call", name, args, pos: t.pos };
			}
			const path = t.v.split(".");
			if (path.some((x) => BAD_KEYS.has(x))) fail("unknown_variable", `Forbidden name "${t.v}"`, t.pos);
			return { k: "var", path, name: t.v, pos: t.pos };
		}
		if (isOp("(")) {
			p++;
			const e = ternary();
			expect(")");
			return e;
		}
		fail("syntax", t.t === "end" ? "Unexpected end of expression" : "Unexpected token", t.pos);
	}
	const mul = binary(unary, ["*", "/", "%"]);
	const add = binary(mul, ["+", "-"]);
	const cmp = binary(add, ["<", "<=", ">", ">="]);
	const eq = binary(cmp, ["==", "!="]);
	const and = binary(eq, ["&&"]);
	const or = binary(and, ["||"]);
	if (toks.length === 1) fail("syntax", "Empty expression", 0);
	const ast = ternary();
	if (peek().t !== "end") fail("syntax", "Unexpected token", peek().pos);
	return ast;
}

/* ═══ Значення ═══ */
const isDec = (v) => v instanceof Dec;
function num(v, pos, what = "number") {
	if (isDec(v)) return v;
	if (typeof v === "number" && Number.isFinite(v)) return D(v);
	if (typeof v === "string" && money.isNumeric(v.trim())) return D(v.trim());
	if (typeof v === "boolean") return D(v ? 1 : 0);
	fail("type", `Expected a ${what}`, pos);
}
const isDateStr = (v) => typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(Date.parse(v + "T00:00:00Z"));
function date(v, pos) {
	if (isDateStr(v)) return v;
	fail("type", "Expected a date YYYY-MM-DD", pos);
}
const truthy = (v) => (isDec(v) ? !v.isZero() : !!v && v !== "");
/** Значення з контексту → значення мови (числа — Dec, рядки-числа лишаються рядками до операції) */
function fromJs(v) {
	if (v === undefined) return null;
	if (typeof v === "number") return Number.isFinite(v) ? D(v) : null;
	if (typeof v === "bigint") return D(v.toString());
	if (v instanceof Date) return v.toISOString().slice(0, 10);
	return v;
}
const utc = (d) => new Date(d + "T00:00:00Z");
const iso = (t) => t.toISOString().slice(0, 10);
function addMonths(d, n) {
	const t = utc(d);
	const day = t.getUTCDate();
	const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + n + 1, 0)).getUTCDate();
	return iso(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + n, Math.min(day, last))));
}
function int(v, pos, min, max) {
	const n = num(v, pos);
	if (!n.eq(n.round(0, "down"))) fail("argument", "Expected an integer", pos);
	const x = Number(n.toString());
	if (x < min || x > max) fail("argument", `Expected an integer from ${min} to ${max}`, pos);
	return x;
}
const listOf = (args) => (args.length === 1 && Array.isArray(args[0]) ? args[0].map(fromJs) : args);

/** Прогресивна шкала: [{ from, rate, fixed? }] */
function normScale(s, pos) {
	let v = s;
	if (typeof v === "string") {
		try {
			v = JSON.parse(v);
		} catch (e) {
			fail("type", "Expected a scale", pos);
		}
	}
	if (!Array.isArray(v) || !v.length) fail("type", "Expected a scale", pos);
	const rows = v.map((r) => ({ from: num(fromJs(r && r.from), pos), rate: num(fromJs(r && r.rate), pos), fixed: r && r.fixed != null ? num(fromJs(r.fixed), pos) : D(0) }));
	for (let i = 1; i < rows.length; i++) if (!rows[i].from.gt(rows[i - 1].from)) fail("argument", "Scale steps must go up", pos);
	return rows;
}
function scaleTax(rows, amount) {
	let tax = D(0);
	let fixed = D(0);
	for (let i = 0; i < rows.length; i++) {
		const lo = rows[i].from;
		if (!amount.gt(lo)) break;
		const hi = rows[i + 1] ? rows[i + 1].from : null;
		const part = (hi && amount.gt(hi) ? hi : amount).minus(lo);
		tax = tax.plus(part.times(rows[i].rate).div(100, DIV_DP));
		fixed = rows[i].fixed;
	}
	return tax.plus(fixed).trim();
}
function scaleRate(rows, amount) {
	let r = rows[0].rate;
	for (const s of rows) if (!amount.lt(s.from)) r = s.rate;
	return r;
}

/* ═══ Функції ═══ lazy: аргументи — вузли, обчислює сама; інакше — значення */
const FUNCS = {
	round: {
		arity: [1, 3],
		fn: (a, pos) => {
			const dp = a.length > 1 ? int(a[1], pos, -12, 30) : 0;
			const x = num(a[0], pos);
			if (dp >= 0) return x.round(dp, roundMode(a[2], pos)).trim();
			const k = D("1" + "0".repeat(-dp));
			return x.div(k, 0, roundMode(a[2], pos)).times(k);
		},
	},
	floor: { arity: [1, 1], fn: (a, pos) => num(a[0], pos).round(0, "floor") },
	ceil: { arity: [1, 1], fn: (a, pos) => num(a[0], pos).round(0, "ceiling") },
	trunc: { arity: [1, 2], fn: (a, pos) => num(a[0], pos).round(a.length > 1 ? int(a[1], pos, 0, 30) : 0, "down").trim() },
	abs: { arity: [1, 1], fn: (a, pos) => num(a[0], pos).abs() },
	min: { arity: [1, 100], fn: (a, pos) => listOf(a).map((x) => num(x, pos)).reduce((m, x) => (x.lt(m) ? x : m)) },
	max: { arity: [1, 100], fn: (a, pos) => listOf(a).map((x) => num(x, pos)).reduce((m, x) => (x.gt(m) ? x : m)) },
	sum: { arity: [1, 100], fn: (a, pos) => listOf(a).reduce((s, x) => (x === null ? s : s.plus(num(x, pos))), D(0)) },
	count: { arity: [1, 100], fn: (a) => D(listOf(a).filter((x) => x !== null).length) },
	avg: {
		arity: [1, 100],
		fn: (a, pos) => {
			const l = listOf(a).filter((x) => x !== null);
			if (!l.length) return null;
			return l.reduce((s, x) => s.plus(num(x, pos)), D(0)).div(l.length, DIV_DP).trim();
		},
	},
	percent: { arity: [2, 2], fn: (a, pos) => num(a[0], pos).times(num(a[1], pos)).div(100, DIV_DP).trim() },
	divide: {
		arity: [2, 3],
		fn: (a, pos) => {
			const b = num(a[1], pos);
			if (b.isZero()) fail("division_by_zero", "Division by zero", pos);
			return num(a[0], pos).div(b, a.length > 2 ? int(a[2], pos, 0, 30) : DIV_DP).trim();
		},
	},
	number: { arity: [1, 1], fn: (a, pos) => (a[0] === null ? null : num(a[0], pos)) },
	text: { arity: [1, 1], fn: (a) => toText(a[0]) },
	len: { arity: [1, 1], fn: (a) => D(Array.isArray(a[0]) ? a[0].length : toText(a[0]).length) },
	date: {
		arity: [1, 3],
		fn: (a, pos) => {
			if (a.length === 1) return date(a[0], pos);
			if (a.length !== 3) fail("argument", "date(y, m, d)", pos);
			const y = int(a[0], pos, 1, 9999);
			const m = int(a[1], pos, 1, 12);
			const d = int(a[2], pos, 1, 31);
			const t = new Date(Date.UTC(y, m - 1, d));
			if (t.getUTCMonth() !== m - 1) fail("argument", "Invalid date", pos);
			return iso(t).padStart(10, "0");
		},
	},
	today: { arity: [0, 0], ctx: true, fn: (a, pos, ctx) => ctx.date },
	year: { arity: [1, 1], fn: (a, pos) => D(date(a[0], pos).slice(0, 4)) },
	month: { arity: [1, 1], fn: (a, pos) => D(Number(date(a[0], pos).slice(5, 7))) },
	day: { arity: [1, 1], fn: (a, pos) => D(Number(date(a[0], pos).slice(8, 10))) },
	add_days: {
		arity: [2, 2],
		fn: (a, pos) => {
			const t = utc(date(a[0], pos));
			t.setUTCDate(t.getUTCDate() + int(a[1], pos, -100000, 100000));
			return iso(t);
		},
	},
	add_months: { arity: [2, 2], fn: (a, pos) => addMonths(date(a[0], pos), int(a[1], pos, -12000, 12000)) },
	eomonth: {
		arity: [1, 2],
		fn: (a, pos) => {
			const d = a.length > 1 ? addMonths(date(a[0], pos), int(a[1], pos, -12000, 12000)) : date(a[0], pos);
			const t = utc(d);
			return iso(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)));
		},
	},
	days_between: { arity: [2, 2], fn: (a, pos) => D(Math.round((utc(date(a[1], pos)) - utc(date(a[0], pos))) / 86400000)) },
	if: { arity: [2, 3], lazy: true },
	coalesce: { arity: [1, 100], lazy: true },
	param: { arity: [1, 2], ctx: true, async: true },
	scale_tax: { arity: [2, 2], ctx: true, async: true },
	scale_rate: { arity: [2, 2], ctx: true, async: true },
};
function roundMode(m, pos) {
	if (m === undefined || m === null) return "half_up";
	if (!money.MODES.includes(m)) fail("argument", `Rounding mode: ${money.MODES.join(", ")}`, pos);
	return m;
}
function toText(v) {
	if (v === null || v === undefined) return "";
	if (isDec(v)) return v.toString();
	if (typeof v === "object") return JSON.stringify(v);
	return String(v);
}

/* ═══ Компіляція з кешем ═══ */
const cache = new Map();
function compile(src) {
	if (src && typeof src === "object" && src.ast) return src;
	const s = String(src == null ? "" : src);
	if (s.length > MAX_LEN) fail("limit", `Expression is longer than ${MAX_LEN} characters`, MAX_LEN);
	if (cache.has(s)) return cache.get(s);
	const ast = parse(s);
	const variables = new Set();
	const params = new Set();
	const functions = new Set();
	(function walk(n) {
		if (!n) return;
		if (n.k === "var") variables.add(n.path[0]);
		if (n.k === "call") {
			functions.add(n.name);
			if (["param", "scale_tax", "scale_rate"].includes(n.name) && n.args[0] && n.args[0].k === "str") params.add(n.args[0].v);
			n.args.forEach(walk);
		}
		["l", "r", "e", "c", "a", "b"].forEach((k) => n[k] && walk(n[k]));
	})(ast);
	const c = { source: s, ast, variables: [...variables], params: [...params], functions: [...functions] };
	if (cache.size > 1000) cache.delete(cache.keys().next().value);
	cache.set(s, c);
	return c;
}

/* ═══ Обчислення ═══ */
/**
 * vars — об'єкт змінних; opts: { date "YYYY-MM-DD" (для today() і param()), param: async (code, date) → значення
 * (рядок / число / об'єкт; undefined — немає), trace: масив, куди пишуться використані параметри }.
 * Повертає Dec, рядок, boolean, null або масив / об'єкт (як є).
 */
async function evaluate(src, vars = {}, opts = {}) {
	const c = compile(src);
	const ctx = { date: opts.date && isDateStr(opts.date) ? opts.date : new Date().toISOString().slice(0, 10), steps: 0, params: 0, param: opts.param, trace: opts.trace };
	return ev(c.ast, vars || {}, ctx);
}

async function getParam(code, d, ctx, pos) {
	if (typeof code !== "string" || !code) fail("argument", "Parameter code is expected", pos);
	if (++ctx.params > MAX_PARAMS) fail("limit", "Too many param() calls", pos);
	if (!ctx.param) fail("param_not_found", `Parameter "${code}" is not available here`, pos);
	const when = d === undefined ? ctx.date : date(d, pos);
	const v = await ctx.param(code, when);
	if (v === undefined) fail("param_not_found", `Parameter "${code}" has no value on ${when}`, pos);
	if (ctx.trace) ctx.trace.push({ code, date: when, value: v });
	return fromJs(v);
}

async function ev(n, vars, ctx) {
	if (++ctx.steps > MAX_STEPS) fail("limit", "Evaluation is too long", n.pos);
	switch (n.k) {
		case "num":
			return n.v;
		case "str":
		case "lit":
			return n.v;
		case "var": {
			let v = vars;
			for (const key of n.path) {
				if (v === null || typeof v !== "object" || !Object.prototype.hasOwnProperty.call(v, key)) fail("unknown_variable", `Unknown variable "${n.name}"`, n.pos);
				v = v[key];
			}
			return fromJs(v);
		}
		case "if": {
			return truthy(await ev(n.c, vars, ctx)) ? ev(n.a, vars, ctx) : ev(n.b, vars, ctx);
		}
		case "un": {
			const v = await ev(n.e, vars, ctx);
			if (n.op === "!") return !truthy(v);
			const x = num(v, n.pos);
			return n.op === "-" ? x.neg() : x;
		}
		case "bin":
			return binOp(n, vars, ctx);
		case "call":
			return call(n, vars, ctx);
	}
	fail("syntax", "Bad expression", n.pos);
}

function eqVals(a, b, pos) {
	if (a === null || b === null) return a === b;
	if (isDec(a) || isDec(b)) {
		if (typeof a === "string" && !money.isNumeric(a.trim())) return false;
		if (typeof b === "string" && !money.isNumeric(b.trim())) return false;
		return num(a, pos).eq(num(b, pos));
	}
	return a === b;
}
function cmpVals(a, b, pos) {
	if (typeof a === "string" && typeof b === "string" && !(money.isNumeric(a) && money.isNumeric(b))) return a < b ? -1 : a > b ? 1 : 0;
	return num(a, pos).cmp(num(b, pos));
}

async function binOp(n, vars, ctx) {
	if (n.op === "&&") return truthy(await ev(n.l, vars, ctx)) ? truthy(await ev(n.r, vars, ctx)) : false;
	if (n.op === "||") return truthy(await ev(n.l, vars, ctx)) ? true : truthy(await ev(n.r, vars, ctx));
	const a = await ev(n.l, vars, ctx);
	const b = await ev(n.r, vars, ctx);
	switch (n.op) {
		case "==":
			return eqVals(a, b, n.pos);
		case "!=":
			return !eqVals(a, b, n.pos);
		case "<":
			return cmpVals(a, b, n.pos) < 0;
		case "<=":
			return cmpVals(a, b, n.pos) <= 0;
		case ">":
			return cmpVals(a, b, n.pos) > 0;
		case ">=":
			return cmpVals(a, b, n.pos) >= 0;
		case "+":
			if ((typeof a === "string" && !money.isNumeric(a.trim())) || (typeof b === "string" && !money.isNumeric(b.trim()))) return toText(a) + toText(b);
			return num(a, n.pos).plus(num(b, n.pos));
		case "-":
			return num(a, n.pos).minus(num(b, n.pos));
		case "*":
			return num(a, n.pos).times(num(b, n.pos));
		case "/": {
			const y = num(b, n.pos);
			if (y.isZero()) fail("division_by_zero", "Division by zero", n.pos);
			return num(a, n.pos).div(y, DIV_DP).trim();
		}
		case "%": {
			const x = num(a, n.pos);
			const y = num(b, n.pos);
			if (y.isZero()) fail("division_by_zero", "Division by zero", n.pos);
			return x.minus(x.div(y, 0, "down").times(y));
		}
		case "^": {
			const e = int(b, n.pos, 0, 64);
			let r = D(1);
			const x = num(a, n.pos);
			for (let i = 0; i < e; i++) r = r.times(x);
			return r;
		}
	}
	fail("syntax", "Bad operator", n.pos);
}

async function call(n, vars, ctx) {
	const f = FUNCS[n.name];
	if (n.name === "if") {
		const c = truthy(await ev(n.args[0], vars, ctx));
		return c ? ev(n.args[1], vars, ctx) : n.args[2] ? ev(n.args[2], vars, ctx) : null;
	}
	if (n.name === "coalesce") {
		for (const a of n.args) {
			const v = await ev(a, vars, ctx);
			if (v !== null && v !== "") return v;
		}
		return null;
	}
	const args = [];
	for (const a of n.args) args.push(await ev(a, vars, ctx));
	if (n.name === "param") return getParam(args[0], args[1], ctx, n.pos);
	if (n.name === "scale_tax" || n.name === "scale_rate") {
		const s = typeof args[0] === "string" && !args[0].trim().startsWith("[") ? await getParam(args[0], undefined, ctx, n.pos) : args[0];
		const rows = normScale(s, n.pos);
		const amount = num(args[1], n.pos);
		return n.name === "scale_tax" ? scaleTax(rows, amount) : scaleRate(rows, amount);
	}
	return f.fn(args, n.pos, ctx);
}

/** Результат → JSON-придатне значення (Dec → рядок) */
function toJson(v) {
	if (isDec(v)) return v.trim().toString();
	if (Array.isArray(v)) return v.map(toJson);
	return v === undefined ? null : v;
}
const typeOf = (v) => (v === null || v === undefined ? "null" : isDec(v) ? "number" : Array.isArray(v) ? "list" : isDateStr(v) ? "date" : typeof v === "object" ? "object" : typeof v === "boolean" ? "bool" : "text");

module.exports = { FormulaError, compile, evaluate, toJson, typeOf, normScale, FUNCTIONS: Object.keys(FUNCS), LIMITS: { MAX_LEN, MAX_DEPTH, MAX_STEPS, MAX_PARAMS } };
