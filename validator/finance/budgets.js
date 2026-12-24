"use strict";
/**
 * Схеми маршрутів "Фінанси → Бюджети" (routes/finance/budgets.js); зміст і права перевіряє controllers/finance/budgets.js.
 */
const { F, params } = require("../core");

const amounts = { type: "array", minItems: 12, maxItems: 12, items: { type: ["string", "number", "null"], maxLength: 40 } };
const money = { type: ["string", "number", "null"], maxLength: 40 };
module.exports = {
	page: { params: params("id") },
	byId: { body: F("id:id", ["id"]) },
	list: { body: F("kind:txt12 year:uint id_organization:id? scenario:txt12 archived:bool") },
	get: { body: F("id:id compare:id? external:bool fact:bool", ["id"]) },
	summary: { body: F("kind:str12 dim:txt12 year:uint currency:txt3 scenario:txt12 external:bool", ["kind"], { organizations: { type: ["array", "null"], maxItems: 200, items: { type: "integer", minimum: 1 } } }) },
	refs: { body: F("kind:str12 dim:txt12 q:txt64", ["kind"]) },
	create: { body: F("kind:str12 dim:txt12 id_organization:id id_department:id? id_project:id? year:uint currency:txt3 scenario:txt12 name:txt191 note:txt1000 source:str8 id_source:id? pct_in:num pct_out:num", ["kind", "id_organization", "year", "source"]) },
	save: {
		body: F("id:id version:uint name:str191 note:txt1000", ["id", "version", "name", "lines"], {
			opening: money,
			lines: { type: "array", maxItems: 3000, items: { type: "object", additionalProperties: false, required: ["section", "ref"], properties: { section: { type: "string", maxLength: 12 }, ref: { type: "string", maxLength: 64 }, a: amounts, q: amounts } } },
		}),
	},
};
