"use strict";
/**
 * Схеми маршрутів "Облік → Запаси" (routes/accounting/inventory.js); зміст перевіряє controllers/accounting/inventory.js.
 */
const { F } = require("../core");

const COMMISSION = "id:id? id_warehouse:id from:date to:date party_vat:bool";
const SUMS = Object.fromEntries(["percent", "vat_rate", "commission", "commission_vat"].map((k) => [k, { type: ["string", "number", "null"], maxLength: 40 }]));

module.exports = {
	empty: { body: F("") },
	recalc: { body: F("id_organization:id?") },
	balances: { body: F("id_organization:id? id_warehouse:id? date:date search:txt100") },
	movements: { body: F("id_organization:id? id_warehouse:id? id_product:id? from:date to:date search:txt100 estimated:bool") },
	layers: { body: F("id_warehouse:id? id_product:id?") },
	landed: { body: F("from:date to:date") },
	receipts: { body: F("q:txt64") },
	customsSave: { body: F("id:id? id_document:id number:str64 date:date currency:txt3 note:txt500", ["id_document", "number", "date", "value_cur"], Object.fromEntries(["value_cur", "rate", "customs_value", "duty_rate", "duty", "excise", "fee", "vat_rate", "vat"].map((k) => [k, { type: ["string", "number", "null"], maxLength: 40 }]))) },
	commissionPreview: { body: F(COMMISSION, ["id_warehouse", "from", "to"], SUMS) },
	commissionSave: { body: F(`${COMMISSION} date:date number:txt64 note:txt500`, ["id_warehouse", "from", "to", "date"], SUMS) },
	landedSave: { body: F("id:id? id_document:id date:date description:str255 currency:txt3 id_supplier:id?", ["id_document", "date", "description", "amount"], { amount: { type: ["string", "number"], maxLength: 40 } }) },
	remove: { body: F("id:id", ["id"]) },
};
