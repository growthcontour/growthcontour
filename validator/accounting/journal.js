"use strict";
/**
 * Схеми маршрутів "Облік → Журнал проводок" (routes/accounting/journal.js); зміст перевіряє controllers/accounting/journal.js.
 */
const { F } = require("../core");

const num = { type: ["string", "number", "null"], maxLength: 40 };
const dims = { type: "object", maxProperties: 5, additionalProperties: { type: ["integer", "string", "null"], maxLength: 20 } };
const lines = {
	type: "array",
	minItems: 1,
	maxItems: 1000,
	items: {
		type: "object",
		additionalProperties: false,
		required: ["dt", "ct", "amount"],
		properties: {
			dt: { type: ["string", "integer"], maxLength: 16 },
			ct: { type: ["string", "integer"], maxLength: 16 },
			amount: num,
			currency: { type: ["string", "null"], maxLength: 3 },
			amount_cur: num,
			qty: num,
			dt_dims: dims,
			ct_dims: dims,
			comment: { type: ["string", "null"], maxLength: 500 },
		},
	},
};
const expr = { type: ["string", "number", "null"], maxLength: 500 };
const templateLines = { ...lines, maxItems: 200, items: { ...lines.items, properties: { ...lines.items.properties, amount: expr, amount_cur: expr, qty: expr } } };
const templateParams = {
	type: "array",
	maxItems: 20,
	items: { type: "object", additionalProperties: false, required: ["code"], properties: { code: { type: "string", maxLength: 32 }, label: { type: ["string", "null"], maxLength: 128 }, value: { type: ["string", "number", "null"], maxLength: 40 } } },
};
const values = { type: "object", maxProperties: 20, additionalProperties: { type: ["string", "number", "null"], maxLength: 40 } };
module.exports = {
	template: { body: F("id:id? id_ledger:id name:str255 description:txt1000 shared:bool active:bool", ["id_ledger", "name", "lines"], { lines: templateLines, params: templateParams }) },
	templateId: { body: F("id:id id_ledger:id", ["id", "id_ledger"]) },
	templateApply: { body: F("id:id id_ledger:id date:date", ["id", "id_ledger", "date"], { values }) },
	impact: { body: F("id_organization:id date:date", ["id_organization", "date"]) },
	empty: { body: F("") },
	byId: { body: F("id:id", ["id"]) },
	list: { body: F("id_organization:id? id_ledger:id? from:date to:date status:txt16 source_type:txt32 q:txt100 account:txt16 page:uint limit:uint") },
	draft: { body: F("id:id? id_organization:id id_ledger:id? date_op:date date_doc:date description:txt1000", ["id_organization", "date_op", "lines"], { lines }) },
	reverse: { body: F("id:id date:date", ["id"]) },
	ledger: { body: F("id_ledger:id", ["id_ledger"]) },
	settings: { body: F("manual_approval:bool four_eyes:bool") },
	dimSearch: { body: F("type:str32 q:txt100", ["type"]) },
	balance: { body: F("id_ledger:id account:str16 date:date", ["id_ledger", "account"]) },
};
