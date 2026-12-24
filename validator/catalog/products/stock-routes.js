"use strict";
/**
 * Схеми маршрутів складу (routes/catalog/products/stock.js): документи, рухи, замовлення постачальникам, звіти, дозамовлення.
 * Склад документа глибше перевіряє validator/catalog/products/stock-documents.js (validateDocument).
 */
const { F, R, params } = require("../../core");

const lines = { type: "array", maxItems: 2000, items: { type: "object", maxProperties: 30 } };
const LIST = "search:str255 status:str20 type:str20 id_warehouse:uint? id_product:uint? date_from:date date_to:date page:uint size:uint";

module.exports = {
	empty: { body: F("") },
	scanAdd: { params: params("id"), body: F("code:txt64 id_product:id? id_variant:uint qty:num? set:num? id_location:id?") },
	id: { params: params("id") },
	newDoc: { params: { type: "object", properties: { type: { type: "string", maxLength: 32, pattern: "^[a-z_]+$" } }, required: ["type"] } },
	reorderList: { body: F("id_warehouse:uint?") },
	reorderCreate: { body: F("", [], { lines }) },
	margin: { body: F("date_from:date date_to:date group:str20 id_integration:uint?") },
	stockReport: { body: F("view:str20 id_warehouse:uint? search:str255") },
	docsList: { body: F(LIST) },
	// Документ: поля перевіряє validateDocument у контролері
	docSave: { body: { type: "object", maxProperties: 100 } },
	docAction: R("id", "version:uint?"),
	expiryList: { body: F("id_warehouse:uint? days:uint? state:str20 search:str255") },
	expiryWriteoff: { body: F("id_warehouse:uint?", [], { ids: { type: "array", maxItems: 2000, items: { type: "integer", minimum: 1 } } }) },
	movements: { body: F(LIST) },
	poList: { body: F("search:str255 status:str20 id_supplier:uint?") },
	poSave: { body: F("id:id? version:uint? header:obj? email:txt254", [], { items: lines, lines }) },
	poStatus: R("id", "status:str20 version:uint?", ["status"]),
	poReceive: R("id", "version:uint? post:bool", [], { lines }),
};
