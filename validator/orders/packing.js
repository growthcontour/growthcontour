"use strict";
/**
 * Схеми маршрутів пакування й листа збору (routes/orders/packing.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/orders/packing/find/
	ordersPackingFind: { body: F("q:str255", ["q"]) },
	// POST /api/orders/packing/:id/done/
	packingIdDone: { params: params("id"), body: loose },
	// GET /orders/picklist/
	ordersPicklistPage: { query: F("ids:str2000") },
	labelsPage: { query: F("ids:str5000 format:str8") },
	waveId: { params: params("id") },
	wavesList: { body: F("status:str16") },
	waveCreate: { body: F("ids:ids note:txt500", ["ids"]) },
	wavePick: { params: params("id"), body: F("id_item:id? code:txt64 qty:num? set:num?") },
	waveStatus: { params: params("id"), body: F("status:str16", ["status"]) },
};
