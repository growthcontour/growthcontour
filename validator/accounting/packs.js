"use strict";
/**
 * Схеми маршрутів "Облік → Пакети країн" (routes/accounting/packs.js).
 */
const { F } = require("../core");

module.exports = {
	empty: { body: F("") },
	code: { body: F("code:str32", ["code"]) },
};
