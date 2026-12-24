"use strict";
/**
 * Схеми маршрутів "Фінанси → Банківські виписки" (routes/finance/bank.js).
 * Файли (multipart) перевіряє маршрут; суми — рядки або числа (точна арифметика).
 */
const { F } = require("../core");

const decimal = { type: ["string", "number", "null"], maxLength: 40 };
const part = F("type:txt16 id_cashflow_item:id? party_type:txt16 id_party:id? id_contract:id? id_order:id? description:txt500", ["amount"], { amount: decimal });

const cred = { type: "object", maxProperties: 10, additionalProperties: { type: ["string", "null"], maxLength: 2000 } };
const link = F("remote_id:str64 id_account:id? date_from:txt10", ["remote_id"]);

module.exports = {
	/* Підключення банків (controllers/finance/bank-api.js) */
	apiSave: { body: F("id:id? id_organization:id? provider:txt32 name:txt128 interval_min:uint active:bool", [], { cred }) },
	apiRemote: { body: F("id:id refresh:bool", ["id"]) },
	apiAccounts: { body: F("id:id", ["id", "rows"], { rows: { type: "array", maxItems: 100, items: link } }) },
	apiStart: { body: F("id:id?") },
	empty: { body: F("") },
	byId: { body: F("id:id", ["id"]) },
	statements: { body: F("id_account:id?") },
	lines: { body: F("id_statement:id? id_account:id? status:txt16 direction:txt8 q:txt64 page:uint limit:uint") },
	process: { body: F("id:id action:str16 remember:bool ids:ids", ["id", "action"], { parts: { type: "array", maxItems: 50, items: part } }) },
	orders: { body: F("id:id q:str40", ["id", "q"]) },
	parties: { body: F("q:str100", ["q"]) },
	rule: {
		body: F(
			"id:id? id_organization:id? name:str255 direction:str8 purpose_contains:txt255 counterparty_contains:txt255 counterparty_code:txt64 op_type:txt16 id_account_from:id? id_cashflow_item:id? party_type:txt16 id_party:id? active:bool sort_order:uint",
			["name", "direction"],
			{ amount_min: decimal, amount_max: decimal }
		),
	},
};
