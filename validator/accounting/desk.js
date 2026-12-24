"use strict";
/** Схеми маршрутів "Облік → Робочий стіл" і "Контроль цілісності" (routes/accounting/desk.js, integrity.js) */
const { F } = require("../core");

module.exports = {
	desk: { body: F("id_organization:id?") },
	signals: { body: F("id_organization:id", ["id_organization"]) },
	start: { body: F("id_ledger:id date_from:date date_to:date", ["id_ledger"]) },
	get: { body: F("id_ledger:id id:id?", ["id_ledger"]) },
	fix: { body: F("id_ledger:id", ["id_ledger", "check"], { check: { enum: require("../../controllers/accounting/integrity").FIXES } }) },
};
