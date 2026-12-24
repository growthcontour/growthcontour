"use strict";
/**
 * Схеми маршрутів "Фінанси → Прибутки і збитки" (routes/finance/pl.js); зміст перевіряє controllers/finance/pl.js.
 */
const { F } = require("../core");

const filter = "from:date to:date by:str16 id_organization:id? external:bool";
module.exports = {
	report: { body: F(filter) },
	detail: { body: F(`${filter} line:str16 item:uint col:str128`, ["line", "col"]) },
	settings: {
		body: F("receipts:bool depreciation:bool", [], {
			items: { type: "array", maxItems: 1000, items: { type: "object", additionalProperties: false, required: ["id", "mode"], properties: { id: { type: "integer", minimum: 1 }, mode: { type: "string", maxLength: 8 } } } },
		}),
	},
};
