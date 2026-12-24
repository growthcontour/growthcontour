"use strict";
/**
 * Схеми маршрутів "Облік → Податки" (routes/accounting/taxes.js); зміст перевіряє controllers/accounting/tax.js.
 */
const { F } = require("../core");

const num = { type: ["string", "number", "null"], maxLength: 40 };
module.exports = {
	empty: { body: F("") },
	remove: { body: F("kind:str16 id:id", ["kind", "id"]) },
	tax: { body: F("id:id? code:str32 country:txt2 name:str255 kind:str16 base_rule:str8 event_rule:str16 rounding:str8 round_dp:txt2 round_mode:str16 recoverable:bool account_output:txt16 account_input:txt16 active:bool", ["code", "name"]) },
	rate: { body: F("id:id? id_tax:id code:str32 name:str255 kind:str16 param_code:txt64 formula:txt2000 sort_order:int active:bool", ["id_tax", "code", "name", "kind"], { value: num }) },
	group: {
		body: F("id:id? code:str32 country:txt2 name:str255 active:bool", ["code", "name"], {
			items: { type: "array", maxItems: 10, items: { type: "object", additionalProperties: false, required: ["id_rate"], properties: { id_rate: { type: "integer", minimum: 1 }, compound: { type: ["boolean", "integer"] } } } },
		}),
	},
	rule: { body: F("id:id? direction:str8 id_organization:id? tax_class:txt32 party_country:txt2 party_kind:str8 date_from:date date_to:date priority:int id_group:id reverse_charge:bool active:bool note:txt500", ["direction", "id_group"]) },
	profiles: { body: F("id_organization:id?") },
	profile: { body: F("id:id? id_organization:id id_tax:id registered:bool reg_number:txt64 date_from:date date_to:date period:str8 note:txt500 benefits:txt5000 budget_accounts:txt5000 declarations:txt1000 legal_source:txt500 rule_version:txt64 date_checked:date id_user_responsible:id?", ["id_organization", "id_tax", "date_from"]) },
	calc: {
		body: F("id_organization:id direction:str8 date:date currency:txt3 prices_include_tax:bool party_country:txt2 party_kind:str8", ["id_organization", "lines"], {
			lines: { type: "array", minItems: 1, maxItems: 200, items: { type: "object", additionalProperties: false, properties: { key: { type: ["string", "null"], maxLength: 64 }, amount: num, qty: num, tax_class: { type: ["string", "null"], maxLength: 32 } } } },
		}),
	},
	register: { body: F("id_organization:id? from:date to:date direction:txt8 id_tax:id?") },
};
