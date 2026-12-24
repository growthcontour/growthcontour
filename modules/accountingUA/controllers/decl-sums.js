"use strict";

/**
 * Суми декларацій для інших частин обліку (податковий календар, нарахування в книзі, звірка з Кабінетом, перевірки).
 * Нові звіти зберігають їх разом зі знімком (data.sums); для звітів попередніх форм — за кодами рядків.
 *   single — єдиний податок до сплати за період; military — збір до сплати; income — дохід наростаючим підсумком;
 *   profit — податок до сплати за останній період; tax — податок за рядком 17 наростаючим підсумком; object — об'єкт
 *   оподаткування; dividends / nonresident — авансові внески і податок нерезидентів наростаючим, *_due — за останній період;
 *   net / pit_year / military_year / pit_total / military_total — ФОП на загальній системі: чистий дохід, нараховано за рік, до сплати за декларацією;
 *   esv — єдиний внесок за себе за рік; zp_carry — авансові внески з дивідендів, не враховані у зменшення податку;
 *   accrued / military_accrued — нараховано наростаючим підсумком (лише нові форми).
 */
const { D } = require("../../../helpers/money");

const parse = (v) => (typeof v === "string" ? JSON.parse(v || "{}") : v || {});
/** Сума рядків знімка за кодами */
function rowSum(data, codes) {
	const d = parse(data);
	return codes.reduce((s, c) => s.plus(((d.rows || []).find((x) => x.code === c) || { cols: [{ value: 0 }] }).cols[0].value || 0), D(0));
}
function sumsOf(code, data) {
	const d = parse(data);
	if (d.sums) return d.sums;
	const s = (...codes) => rowSum(d, codes).toFixed(2);
	if (code === "single3") return { single: s("c05", "c12"), military: s("c09"), income: s("c01", "c10") };
	if (code === "profit") return { income: s("c01"), object: s("c04"), tax: s("c05"), profit: s("c05") };
	if (code === "fop_general") return { net: s("g08"), pit_year: s("g09"), military_year: s("g13"), pit: s("g11"), military: s("g15"), pit_total: s("g11"), military_total: s("g15"), esv: s("g17") };
	return {};
}
module.exports = { sumsOf };
