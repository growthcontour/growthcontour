"use strict";

/**
 * Контрольні суми українських номерів. На вході — нормалізований номер (лише цифри).
 *   edrpou(code)  — код ЄДРПОУ, 8 цифр: ваги 1..7 (для кодів від 30000000 до 60000000 — 7,1..6); якщо остача ≥ 10 —
 *                   ваги +2 і повторно; остача 10 → 0
 *   rnokpp(code)  — РНОКПП, 10 цифр: ваги −1, 5, 7, 9, 4, 6, 10, 5, 7; (сума mod 11) mod 10 = 10-та цифра
 *   vatIpn(code)  — ІПН платника ПДВ, 12 цифр: ваги 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47; (сума mod 11) mod 10 = 12-та цифра
 */
const digits = (s, n) => (new RegExp(`^\\d{${n}}$`).test(String(s || "")) ? String(s).split("").map(Number) : null);

function edrpou(code) {
	const d = digits(code, 8);
	if (!d) return false;
	const n = Number(code);
	const base = n < 30000000 || n > 60000000 ? [1, 2, 3, 4, 5, 6, 7] : [7, 1, 2, 3, 4, 5, 6];
	const sum = (w) => w.reduce((s, x, i) => s + x * d[i], 0) % 11;
	let r = sum(base);
	if (r >= 10) {
		r = sum(base.map((x) => x + 2));
		if (r >= 10) r = 0;
	}
	return r === d[7];
}

function rnokpp(code) {
	const d = digits(code, 10);
	if (!d) return false;
	const w = [-1, 5, 7, 9, 4, 6, 10, 5, 7];
	const s = w.reduce((a, x, i) => a + x * d[i], 0);
	return (((s % 11) + 11) % 11) % 10 === d[9];
}

function vatIpn(code) {
	const d = digits(code, 12);
	if (!d) return false;
	const w = [11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47];
	const s = w.reduce((a, x, i) => a + x * d[i], 0);
	return (s % 11) % 10 === d[11];
}

module.exports = { edrpou, rnokpp, vatIpn };
