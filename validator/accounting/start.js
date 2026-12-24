"use strict";
/** Схеми маршрутів "Початок роботи" і "Початкові залишки" (routes/accounting/start.js); зміст перевіряють controllers/accounting/start.js, opening.js */
const { F } = require("../core");

const num = { type: ["string", "number", "null"], maxLength: 40 };
const dims = { type: "object", maxProperties: 5, additionalProperties: { type: ["integer", "string", "null"], maxLength: 20 } };
const section = { enum: ["money", "debt", "stock", "assets", "other"] };
module.exports = {
	org: { body: F("id_organization:id", ["id_organization"]) },
	run: { body: F("id_organization:id", ["id_organization", "action"], { action: { enum: ["pack", "ledger", "year", "closing"] } }) },
	skip: { body: F("id_organization:id step:str48 note:txt255", ["id_organization", "step"]) },
	begin: { body: F("id_organization:id date_start:date", ["id_organization", "date_start"]) },
	rows: { body: F("id_organization:id page:uint", ["id_organization", "section"], { section }) },
	row: { body: F("id_organization:id id:id? account:str16 currency:txt3 comment:txt255", ["id_organization", "account", "side", "amount"], { side: { enum: ["dt", "ct"] }, amount: num, amount_cur: num, qty: num, dims }) },
	remove: { body: F("id_organization:id id:id?", ["id_organization"], { section }) },
	fill: { body: F("id_organization:id", ["id_organization", "section"], { section: { enum: ["money", "debt", "stock", "assets"] } }) },
};
