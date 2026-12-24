"use strict";
/** Схеми маршрутів "Облік → Податковий календар" (routes/accounting/tax-calendar.js); зміст перевіряє controllers/accounting/tax-calendar.js. */
const { F } = require("../core");
const decimal = { type: ["string", "number", "null"], maxLength: 40 };

module.exports = {
	list: { body: F("id_organization:id year:uint", ["id_organization", "year"]) },
	byId: { body: F("id:id", ["id"]) },
	save: {
		body: F("id:id? id_organization:id? kind:str12 title:txt255 period:txt16 date_due:date date_internal:date status:txt12 id_responsible:id? note:txt500", [], { amount_plan: decimal, amount_fact: decimal }),
	},
	settings: {
		body: F("id_organization:id date_start:date internal_days:uint remind_days:str64 id_responsible:id? id_manager:id?", ["id_organization", "date_start", "remind_days"], {
			opening: { type: "array", maxItems: 50, items: { type: "object", additionalProperties: false, required: ["tax", "amount"], properties: { tax: { type: "string", maxLength: 32 }, amount: { type: ["string", "number"], maxLength: 40 } } } },
		}),
	},
};
