"use strict";
/**
 * Схеми маршрутів "Облік → Фінансова звітність" (routes/accounting/statements.js); зміст перевіряє controllers/accounting/statements.js.
 */
const { F } = require("../core");

module.exports = {
	empty: { body: F("") },
	id: { body: F("id:id", ["id"]) },
	report: { body: F("id_form:id id_ledger:id from:str7 to:str7 compare:txt16", ["id_form", "id_ledger", "from", "to"]) },
	save: { body: F("id:id? code:txt48 kind:str16 chart:txt32 active:bool", ["kind"], { names: { type: "object" }, definition: { type: ["object", "string"] } }) },
};
