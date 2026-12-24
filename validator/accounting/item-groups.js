"use strict";
/** Схеми маршрутів "Облік → Групи обліку номенклатури" (routes/accounting/item-groups.js); зміст перевіряє controllers/accounting/item-groups.js. */
const { F } = require("../core");
const list = (max, properties) => ({ type: "array", maxItems: max, items: { type: "object", additionalProperties: false, required: Object.keys(properties), properties } });

module.exports = {
	byId: { body: F("id:id", ["id"]) },
	search: { body: F("q:str64", ["q"]) },
	save: {
		body: F("id:id? name:str191 note:txt500", ["name"], {
			accounts: list(200, { id_chart: { type: "integer", minimum: 1 }, role: { type: "string", enum: ["stock", "cogs", "revenue"] }, account: { type: "string", maxLength: 32 } }),
			links: list(5000, { type: { type: "string", enum: ["product", "category"] }, id: { type: "integer", minimum: 1 } }),
		}),
	},
};
