"use strict";
/** Схеми маршрутів "Імпорт даних" (routes/accounting/import.js); зміст перевіряє controllers/accounting/import.js */
const { F } = require("../core");

const id = { body: F("id:id", ["id"]) };
const word = { type: "string", maxLength: 32 };
module.exports = {
	id,
	list: { body: F("id_organization:id", ["id_organization"]) },
	save: {
		body: F("id:id sheet:uint header:uint", ["id"], {
			mapping: { type: "array", maxItems: 60, items: word },
			options: { type: "object", maxProperties: 10, additionalProperties: false, properties: { ...Object.fromEntries(["role", "party_kind", "contract_kind", "asset_kind", "useful_unit", "depreciation_start", "item_type", "item_status", "id_warehouse", "id_schedule"].map((k) => [k, word])), pair: { type: "integer", minimum: 0, maximum: 20 } } },
		}),
	},
	match: { body: F("id:id", ["id", "type", "key", "value"], { type: { type: "string", pattern: "^[a-z][a-z0-9_]{0,31}$" }, key: { type: "string", minLength: 1, maxLength: 1000 }, party: { type: ["string", "null"], pattern: "^s?\\d{1,10}$" }, value: { type: "string", maxLength: 32 } }) },
};
