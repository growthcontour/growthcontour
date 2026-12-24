"use strict";
/**
 * Схеми маршрутів "Фінанси → Взаєморозрахунки" (routes/finance/settlements.js).
 * Суми — рядки або числа (точна арифметика); зміст перевіряє controllers/finance/settlements.js.
 */
const { F } = require("../core");

const decimal = { type: ["string", "number"], maxLength: 40 };
const partyParams = { type: "object", properties: { type: { type: "string", enum: ["client", "supplier"] }, id: { type: "integer", minimum: 1, maximum: 4294967295 } }, required: ["type", "id"] };
const offset = F("party_type:str16 id_party:id id_contract:id?", ["party_type", "id_party"]);

module.exports = {
	empty: { body: F("") },
	byId: { body: F("id:id", ["id"]) },
	partyPage: { params: partyParams },
	actPage: { params: partyParams },
	aging: { body: F("side:txt16 id_organization:id? currency:txt3 party_type:txt16 as_of:date overdue_only:bool q:txt100") },
	party: { body: F("party_type:str16 id_party:id id_organization:id? currency:txt3 id_contract:id? from:date to:date", ["party_type", "id_party"]) },
	adjust: {
		body: F(
			"party_type:str16 id_party:id id_organization:id id_contract:id? currency:str3 doc_date:date direction:str16 reason:str500 document:txt128 opening:bool action:txt16 basis:txt16",
			["party_type", "id_party", "id_organization", "currency", "doc_date", "direction", "amount", "reason"],
			{ amount: decimal, offset: { anyOf: [offset, { type: "null" }] } }
		),
	},
	settings: { body: F("accrual_on:str16 credit_check:str16 tax_check:str16 tax_check_days:uint", ["accrual_on", "credit_check"], { reminder_days: { type: "array", maxItems: 10, items: { type: "integer", minimum: 1, maximum: 365 } } }) },
};
