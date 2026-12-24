"use strict";
/**
 * Схеми маршрутів "Облік → Плани рахунків" (routes/accounting/charts.js); зміст перевіряє controllers/accounting/charts.js.
 */
const { F } = require("../core");

const dims = {
	type: "array",
	maxItems: 5,
	items: { type: "object", additionalProperties: false, required: ["id_type"], properties: { id_type: { type: "integer", minimum: 1 }, required: { type: ["boolean", "integer"] } } },
};
module.exports = {
	empty: { body: F("") },
	byId: { body: F("id:id", ["id"]) },
	install: { body: F("code:str32", ["code"]) },
	chart: { body: F("id:id? code:str32 name:str255 country:txt2 standard:txt32 check_correspondence:bool active:bool organizations:ids", ["name"]) },
	accounts: { body: F("id_chart:id", ["id_chart"]) },
	account: { body: F("id:id? id_chart:id? code:str16 id_parent:id? name:str255 type:str16 kind:str16 currency:bool quantity:bool active:bool note:txt1000", ["code", "name", "type"], { dims }) },
	correspondence: { body: F("id_chart:id dt:str16 ct:str16 note:txt255", ["id_chart", "dt", "ct"]) },
	dimType: { body: F("id:id? code:str32 name:str255 active:bool", ["name"]) },
	dimValues: { body: F("id_type:id", ["id_type"]) },
	dimValue: { body: F("id:id? id_type:id code:txt64 name:str255 active:bool", ["id_type", "name"]) },
	dimSearch: { body: F("type:str32 q:txt100", ["type"]) },
};
