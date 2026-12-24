"use strict";
/** Схеми маршрутів "Облік → Розподіл витрат" (routes/accounting/costs.js); зміст перевіряє controllers/accounting/allocation.js. */
const { F } = require("../core");

const num = { type: ["string", "number", "null"], maxLength: 40 };
const id = { type: ["integer", "string", "null"], maxLength: 12 };
const rows = (max, properties, required) => ({ type: "array", maxItems: max, items: { type: "object", additionalProperties: false, required, properties } });
module.exports = {
	org: { body: F("id_organization:id", ["id_organization"]) },
	byId: { body: F("id:id", ["id"]) },
	period: { body: F("id_organization:id period:str7", ["id_organization", "period"]) },
	range: { body: F("id_organization:id from:str7 to:str7 accounts:txt255", ["id_organization", "from", "to"]) },
	save: {
		body: F(
			"id:id? id_organization:id name:str191 kind:str16 source_accounts:str255 target_account:str32 base:txt16 base_accounts:txt255 base_side:txt8 behavior:txt16 account_rest:txt32 only_done:bool only_unassigned:bool period_from:txt7 period_to:txt7 active:bool",
			["id_organization", "name", "kind", "source_accounts", "target_account"],
			{ normal_base: num, sort_order: { type: ["integer", "string", "null"], maxLength: 6 }, shares: rows(200, { department: id, project: id, share: num }, ["share"]) }
		),
	},
	plans: { body: F("id_organization:id period:str7 copy_to:txt7", ["id_organization", "period", "rows"], { rows: rows(1000, { account: { type: "string", maxLength: 32 }, department: id, project: id, amount: num }, ["account", "amount"]) }) },
};
