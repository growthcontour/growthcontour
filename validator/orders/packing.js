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
};
