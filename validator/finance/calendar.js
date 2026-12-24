"use strict";
/**
 * Схеми маршрутів "Фінанси → Платіжний календар" (routes/finance/calendar.js).
 * Суми — рядки або числа (точна арифметика); зміст і права перевіряє controllers/finance/calendar.js.
 */
const { F } = require("../core");

const decimal = { type: ["string", "number", "null"], maxLength: 40 };
const sources = { type: "array", maxItems: 4, items: { type: "string", maxLength: 16 } };

module.exports = {
	forecast: { body: F("id_organization:id? currency:txt3 step:txt8 periods:uint overdue:bool", [], { sources, min_balance: decimal }) },
	plans: { body: F("id_organization:id? currency:txt3 all:bool") },
	byId: { body: F("id:id", ["id"]) },
	plan: {
		body: F(
			"id:id? id_organization:id direction:str3 id_cashflow_item:id? id_account:id? currency:str3 date_start:date repeat_kind:str8 repeat_every:uint date_end:date? id_client:id? id_supplier:id? counterparty:txt255 id_contract:id? description:txt500 active:bool",
			["id_organization", "direction", "currency", "date_start", "amount"],
			{ amount: decimal }
		),
	},
	occurrence: { body: F("id:id due_date:date mode:str8 id_account:id? op_date:date", ["id", "due_date"], { amount: decimal }) },
	settings: { body: F("currency:txt3 overdue:bool", [], { sources, min_balance: decimal }) },
};
