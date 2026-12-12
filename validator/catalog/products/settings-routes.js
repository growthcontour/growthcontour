"use strict";
/**
 * Схеми маршрутів налаштувань каталогу й валют (routes/catalog/products/settings.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/settings/get/
	productsSettingsGet: { body: F("") },
	// POST /api/catalog/products/settings/:key/save/
	settingsKeySave: { params: { type: "object", properties: { key: { type: "string", minLength: 1, maxLength: 64, pattern: "^[a-z0-9_.-]+$" } }, required: ["key"] }, body: F("value:any") },
	// POST /api/catalog/products/currencies/get/
	productsCurrenciesGet: { body: F("") },
	// POST /api/catalog/products/currencies/provider/test/
	currenciesProviderTest: { body: F("key:str64") },
	// POST /api/catalog/products/currencies/base/
	productsCurrenciesBase: { body: F("code:str3 name:txt64 symbol:txt16 rate:num? apply:bool mode:txt20 round:any step:any minus:any") },
	// POST /api/catalog/products/currencies/accept/
	productsCurrenciesAccept: { body: F("code:str3 accept:bool") },
	// POST /api/catalog/products/currencies/save/
	productsCurrenciesSave: { body: F("base_format:any list:arr") },
	// POST /api/catalog/products/currencies/recalc/
	productsCurrenciesRecalc: { body: F("apply:bool codes:strs") },
	// POST /api/catalog/products/currencies/pull/
	productsCurrenciesPull: { body: F("") },
	// POST /api/catalog/products/formula/recalc/
	productsFormulaRecalc: { body: F("apply:bool") },
};
