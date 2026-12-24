"use strict";
/**
 * Схеми маршрутів "Фінанси → Договори" (routes/finance/contracts.js).
 * Суми — рядки або числа (точна арифметика); зміст перевіряє controllers/finance/contracts.js.
 */
const { F, params } = require("../core");

const decimal = { type: ["string", "number", "null"], maxLength: 40 };
const sched = F("kind:str16 due_date:date description:txt255 done:bool date_done:date", ["due_date"], { amount: decimal });

module.exports = {
	id: { params: params("id") },
	file: { params: params("id fid") },
	upload: { params: params("id") },
	empty: { body: F("") },
	byId: { body: F("id:id", ["id"]) },
	list: { body: F("id_organization:id? status:txt16 kind:txt16 id_client:id? id_supplier:id? ending_days:uint q:txt64 page:uint limit:uint") },
	save: {
		body: F(
			"id:id? id_organization:id number:str64 title:txt255 kind:str16 status:str16 id_client:id? id_supplier:id? is_default:bool currency:str3 payment_terms:str16 payment_days:uint " +
				"date_sign:date date_start:date date_end:date auto_renew:bool renew_months:uint notice_days:uint id_user:id? id_deal:id? note:txt5000",
			["id_organization", "number", "kind", "status", "currency", "payment_terms"],
			{ amount_total: decimal, credit_limit: decimal, prepay_percent: decimal, schedule: { type: "array", maxItems: 500, items: sched } }
		),
	},
	addendum: {
		body: F("id:id? id_contract:id number:str64 title:txt255 date_sign:date date_from:date id_file:id? note:txt1000", ["id_contract", "number", "date_from", "changes"], {
			changes: { type: "object", maxProperties: 10, additionalProperties: { type: ["string", "number", "boolean", "null"], maxLength: 255 } },
		}),
	},
	penalties: {
		body: F("id_contract:id", ["id_contract", "rows"], {
			rows: { type: "array", maxItems: 50, items: F("event:str16 party:str8 mode:str8 grace_days:uint legal_cap:bool description:txt500", ["event", "party", "mode", "rate"], { rate: decimal, cap_percent: decimal }) },
		}),
	},
	claim: {
		body: F("id_contract:id id_penalty:id number:txt64 date_claim:date date_from:date date_to:date due:date done:date document:txt128 note:txt1000", ["id_contract", "id_penalty", "date_from", "date_to"], { base: decimal }),
	},
	claimStatus: { body: F("id:id status:str16 accepted:bool date:date reason:txt500", ["id", "status"], { amount: decimal }) },
	fileDelete: { body: F("id:id fid:id", ["id", "fid"]) },
	counterparties: { body: F("q:str100", ["q"]) },
	options: { body: F("id_organization:id? id_client:id? id_supplier:id? include:id?") },
	assign: { params: params("id"), body: F("id_contract:id?") },
};
