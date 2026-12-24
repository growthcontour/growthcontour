"use strict";
/**
 * Схеми маршрутів "Облік → Бухгалтерські звіти" (routes/accounting/reports.js); зміст перевіряє controllers/accounting/reports.js.
 */
const { F } = require("../core");

const filters = { type: "array", maxItems: 5, items: { type: "object", additionalProperties: false, required: ["type", "id"], properties: { type: { type: "string", maxLength: 32 }, id: { type: "integer", minimum: 1 } } } };
const group = { type: "array", maxItems: 2, items: { type: "string", maxLength: 32 } };
module.exports = {
	ledgerOnly: { body: F("id_ledger:id", ["id_ledger"]) },
	statement: { body: F("id_ledger:id from:date to:date accounts:txt255 currency:bool zero:bool", ["id_ledger"], { group, filters }) },
	registration: { body: F("id_ledger:id from:date to:date accounts:txt255", ["id_ledger"], { filters }) },
	generalLedger: { body: F("id_ledger:id from:date to:date accounts:txt255", ["id_ledger"]) },
	dimSearch: { body: F("type:str32 q:txt100", ["type"]) },
	tb: { body: F("id_ledger:id from:date to:date level:uint zero:bool", ["id_ledger"]) },
	card: { body: F("id_ledger:id account:str16 from:date to:date slot:uint dim:uint", ["id_ledger", "account"], { filters }) },
	analysis: { body: F("id_ledger:id account:str16 from:date to:date", ["id_ledger", "account"]) },
	dims: { body: F("id_ledger:id account:str16 slot:uint from:date to:date zero:bool", ["id_ledger", "account"]) },
	docs: { body: F("id_ledger:id from:date to:date op_type:str32", ["id_ledger"]) },
	result: { body: F("id_ledger:id from:date to:date", ["id_ledger"]) },
};
