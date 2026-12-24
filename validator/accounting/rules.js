"use strict";
/**
 * Схеми маршрутів "Облік → Правила проведення" (routes/accounting/rules.js); зміст перевіряє controllers/accounting/posting.js.
 */
const { F } = require("../core");

const expr = { type: ["string", "null"], maxLength: 2000 };
const dims = { type: "object", maxProperties: 10, additionalProperties: { type: ["string", "null"], maxLength: 500 } };
const lines = {
	type: "array",
	minItems: 1,
	maxItems: 50,
	items: {
		type: "object",
		additionalProperties: false,
		required: ["dt", "ct", "amount"],
		properties: { dt: expr, ct: expr, amount: expr, currency: expr, amount_cur: expr, qty: expr, dt_dims: dims, ct_dims: dims, comment: { type: ["string", "null"], maxLength: 500 }, each: { type: ["string", "null"], maxLength: 100 } },
	},
};
module.exports = {
	chart: { body: F("id_chart:id history:bool", ["id_chart"]) },
	history: { body: F("id_chart:id code:str64", ["id_chart", "code"]) },
	rule: { body: F("id:id? id_chart:id code:str64 doc_type:str32 name:str255 date_from:date date_to:date sort_order:int active:bool note:txt1000", ["id_chart", "doc_type", "name", "lines"], { condition: expr, lines }) },
	byId: { body: F("id:id", ["id"]) },
	queue: { body: F("status:txt16 source_type:txt32") },
	empty: { body: F("") },
	repost: { body: F("source_type:txt32 from:date to:date id_organization:id?", ["from", "to"]) },
	resolve: { body: F("id:id action:str16", ["id", "action"]) },
	test: { body: F("source_type:str32 source_id:id", ["source_type", "source_id"]) },
};
