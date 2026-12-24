"use strict";

/**
 * Точна десяткова арифметика для грошей, курсів і кількостей (без float).
 *
 * Число зберігається як BigInt + масштаб (кількість знаків після коми): 12.345 → { i: 12345n, s: 3 }.
 * Додавання, віднімання і множення — точні; ділення — до заданої кількості знаків з правилом округлення.
 * Значення незмінні: кожна операція повертає новий Dec.
 *
 *   const { D, round, roundCurrency, allocate, sum } = require("helpers/money");
 *   D("0.1").plus("0.2").toString()                 → "0.3"
 *   D("100").div(3, 2).toString()                   → "33.33"
 *   roundCurrency("10.005", "UAH").toString()       → "10.01"  (точність валюти з довідника / ISO 4217)
 *   allocate("100.00", [1, 1, 1], 2)                → ["33.34", "33.33", "33.33"]  (сума не губиться)
 *
 * Правила округлення (mode): half_up (типове, "комерційне"), half_even ("банківське"), half_down, up (від нуля),
 * down (до нуля, відкидання), ceiling (до +∞), floor (до −∞).
 * У базу (DECIMAL) писати рядок: dec.toFixed(n) або dec.toString(); toNumber() — лише для показу і графіків.
 */

const MODES = ["half_up", "half_even", "half_down", "up", "down", "ceiling", "floor"];
const MAX_SCALE = 30;
const NUM_RE = /^([+-])?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

class Dec {
	constructor(i, s) {
		this.i = i; // BigInt — ціле "без коми"
		this.s = s; // масштаб: знаків після коми
	}

	/** Привести до спільного масштабу */
	static _align(a, b) {
		if (a.s === b.s) return [a.i, b.i, a.s];
		if (a.s > b.s) return [a.i, b.i * 10n ** BigInt(a.s - b.s), a.s];
		return [a.i * 10n ** BigInt(b.s - a.s), b.i, b.s];
	}

	plus(x) {
		const [a, b, s] = Dec._align(this, D(x));
		return new Dec(a + b, s).trim();
	}
	minus(x) {
		const [a, b, s] = Dec._align(this, D(x));
		return new Dec(a - b, s).trim();
	}
	times(x) {
		const o = D(x);
		return new Dec(this.i * o.i, this.s + o.s).trim();
	}
	/** Ділення до dp знаків (типово 10) з правилом округлення */
	div(x, dp = 10, mode = "half_up") {
		const o = D(x);
		if (o.i === 0n) throw new RangeError("Division by zero");
		// this / o = (this.i / 10^this.s) / (o.i / 10^o.s); рахуємо з запасом в 1 знак і округлюємо
		const scale = dp + 1;
		const num = this.i * 10n ** BigInt(scale + o.s);
		const den = o.i * 10n ** BigInt(this.s);
		return roundRaw(num, den, scale, dp, mode);
	}
	neg() {
		return new Dec(-this.i, this.s);
	}
	abs() {
		return this.i < 0n ? this.neg() : this;
	}
	sign() {
		return this.i > 0n ? 1 : this.i < 0n ? -1 : 0;
	}
	isZero() {
		return this.i === 0n;
	}
	cmp(x) {
		const [a, b] = Dec._align(this, D(x));
		return a > b ? 1 : a < b ? -1 : 0;
	}
	eq(x) {
		return this.cmp(x) === 0;
	}
	gt(x) {
		return this.cmp(x) > 0;
	}
	gte(x) {
		return this.cmp(x) >= 0;
	}
	lt(x) {
		return this.cmp(x) < 0;
	}
	lte(x) {
		return this.cmp(x) <= 0;
	}
	/** Округлити до dp знаків */
	round(dp = 2, mode = "half_up") {
		if (dp >= this.s) return this;
		return roundRaw(this.i, 1n, this.s, dp, mode);
	}
	/** Прибрати зайві нулі в кінці дробової частини */
	trim() {
		let { i, s } = this;
		while (s > 0 && i % 10n === 0n) {
			i /= 10n;
			s--;
		}
		return s === this.s ? this : new Dec(i, s);
	}
	/** Рядок з рівно dp знаками (з округленням): для DECIMAL у базі і для документів */
	toFixed(dp = 2, mode = "half_up") {
		const r = this.round(dp, mode);
		return fmt(r.i * 10n ** BigInt(dp - Math.min(dp, r.s)), dp);
	}
	toString() {
		return fmt(this.i, this.s);
	}
	toJSON() {
		return this.toString();
	}
	toNumber() {
		return Number(this.toString());
	}
	valueOf() {
		return this.toNumber();
	}
}

function fmt(i, s) {
	const neg = i < 0n;
	let t = (neg ? -i : i).toString();
	if (s > 0) {
		t = t.padStart(s + 1, "0");
		t = t.slice(0, -s) + "." + t.slice(-s);
	}
	return (neg && /[1-9]/.test(t) ? "-" : "") + t;
}

/**
 * num/den — значення з масштабом scale; округлити до dp знаків (dp ≤ scale).
 * Ділення BigInt відкидає дробову частину до нуля, остача визначає напрям.
 */
function roundRaw(num, den, scale, dp, mode) {
	if (!MODES.includes(mode)) throw new RangeError("Unknown rounding mode: " + mode);
	if (den < 0n) {
		num = -num;
		den = -den;
	}
	const k = den * 10n ** BigInt(scale - dp);
	let q = num / k;
	const r = num % k;
	if (r !== 0n) {
		const neg = num < 0n;
		const twice = (r < 0n ? -r : r) * 2n;
		let away;
		switch (mode) {
			case "up":
				away = true;
				break;
			case "down":
				away = false;
				break;
			case "ceiling":
				away = !neg;
				break;
			case "floor":
				away = neg;
				break;
			case "half_up":
				away = twice >= k;
				break;
			case "half_down":
				away = twice > k;
				break;
			case "half_even":
				away = twice > k || (twice === k && (q < 0n ? -q : q) % 2n === 1n);
				break;
		}
		if (away) q += neg ? -1n : 1n;
	}
	return new Dec(q, dp).trim();
}

/** Створити число: рядок ("12.50", "-1e-3", "1 234,5" — ні), число, BigInt або Dec. Порожнє / null → 0 */
function D(x) {
	if (x instanceof Dec) return x;
	if (x === null || x === undefined || x === "") return new Dec(0n, 0);
	if (typeof x === "bigint") return new Dec(x, 0);
	if (typeof x === "number") {
		if (!Number.isFinite(x)) throw new RangeError("Not a finite number: " + x);
		// Найкоротше точне представлення числа (0.1 → "0.1", не 0.1000000000000000055…)
		x = String(x);
	}
	const m = NUM_RE.exec(String(x).trim());
	if (!m || (!m[2] && !m[3])) throw new RangeError("Not a number: " + x);
	const frac = m[3] || "";
	let i = BigInt((m[2] || "0") + frac);
	let s = frac.length;
	const e = m[4] ? parseInt(m[4], 10) : 0;
	if (e > 0) {
		const shift = Math.min(e, s);
		s -= shift;
		i *= 10n ** BigInt(e - shift);
	} else if (e < 0) s -= e;
	if (s > MAX_SCALE) {
		const r = roundRaw(i, 1n, s, MAX_SCALE, "half_up");
		i = r.i;
		s = r.s;
	}
	if (m[1] === "-") i = -i;
	return new Dec(i, s).trim();
}

/** Чи можна прочитати як число */
function isNumeric(x) {
	try {
		D(x);
		return true;
	} catch (e) {
		return false;
	}
}

const round = (x, dp = 2, mode = "half_up") => D(x).round(dp, mode);
const sum = (list) => (list || []).reduce((acc, x) => acc.plus(x), D(0));
const max = (...xs) => xs.map(D).reduce((a, b) => (b.gt(a) ? b : a));
const min = (...xs) => xs.map(D).reduce((a, b) => (b.lt(a) ? b : a));

/* ═══ Валюти: кількість знаків ═══════════════════════════════════════════
 * ISO 4217 minor units: усе, чого немає в списку, — 2 знаки. Довідник "Валюти" (налаштування каталогу)
 * може задати інше значення — setDecimals() викликає controllers/orders/currency.js при оновленні кешу.
 */
const ISO_DECIMALS = {
	BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
	BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
	CLF: 4, UYW: 4,
};
let overrides = {};

/** Кількість знаків валюти: довідник → ISO 4217 → 2 */
function decimalsOf(code) {
	const c = String(code || "").toUpperCase();
	if (Number.isInteger(overrides[c])) return overrides[c];
	return Object.prototype.hasOwnProperty.call(ISO_DECIMALS, c) ? ISO_DECIMALS[c] : 2;
}

/** Точність валют із довідника: { CODE: decimals } (замінює попередні) */
function setDecimals(map) {
	const next = {};
	for (const [k, v] of Object.entries(map || {})) {
		const n = Number(v);
		if (/^[A-Z]{3}$/.test(k) && Number.isInteger(n) && n >= 0 && n <= 6) next[k] = n;
	}
	overrides = next;
}

/** Округлити суму за точністю валюти */
const roundCurrency = (x, code, mode = "half_up") => D(x).round(decimalsOf(code), mode);

/** Рядок для DECIMAL у базі з точністю валюти */
const fixedCurrency = (x, code, mode = "half_up") => D(x).toFixed(decimalsOf(code), mode);

/**
 * Перерахунок за курсом: amount × rate / units (курс — скільки цільової валюти за units одиниць вихідної),
 * результат — з точністю цільової валюти (або dp).
 */
function convert(amount, rate, { units = 1, to = null, dp = null, mode = "half_up" } = {}) {
	const r = D(amount).times(rate);
	const v = Number(units) > 1 ? r.div(units, 12, mode) : r;
	return v.round(dp !== null ? dp : to ? decimalsOf(to) : 2, mode);
}

/**
 * Розподілити суму пропорційно вагам без втрати копійок (метод найбільших залишків):
 * allocate("100", [1, 1, 1], 2) → [33.34, 33.33, 33.33]. Ваги — невід'ємні; усі нульові → порівну.
 * Повертає масив Dec; сума елементів дорівнює total, округленому до dp.
 */
function allocate(total, weights, dp = 2) {
	const t = D(total).round(dp);
	const n = (weights || []).length;
	if (!n) return [];
	let w = weights.map(D);
	if (w.some((x) => x.sign() < 0)) throw new RangeError("Negative weight");
	if (w.every((x) => x.isZero())) w = w.map(() => D(1));
	// Усе в найменших одиницях (копійках), щоб працювати з цілими
	const T = t.i * 10n ** BigInt(dp - t.s);
	const scale = w.reduce((m, x) => Math.max(m, x.s), 0);
	const W = w.map((x) => x.i * 10n ** BigInt(scale - x.s));
	const sw = W.reduce((a, b) => a + b, 0n);
	const neg = T < 0n;
	const abs = neg ? -T : T;
	const parts = W.map((x) => (abs * x) / sw);
	const rest = W.map((x, i) => ({ i, r: (abs * x) % sw }));
	let left = abs - parts.reduce((a, b) => a + b, 0n);
	rest.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
	for (let k = 0; left > 0n; k = (k + 1) % n, left--) parts[rest[k].i] += 1n;
	return parts.map((p) => new Dec(neg ? -p : p, dp).trim());
}

module.exports = { D, Dec, MODES, isNumeric, round, sum, max, min, decimalsOf, setDecimals, roundCurrency, fixedCurrency, convert, allocate, ISO_DECIMALS };
