"use strict";
/**
 * Схеми маршрутів історії товарів (routes/catalog/products/history.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/:id/history/
	productsIdHistory: { params: params("id"), body: F("limit:uint offset:uint") },
	// POST /api/catalog/products/:id/history/prices/
	idHistoryPrices: { params: params("id"), body: F("days:uint variant:uint?") },
	// POST /api/catalog/products/:id/history/revert/
	idHistoryRevert: { params: params("id"), body: F("ts:str40", ["ts"]) },
	// POST /api/catalog/history/batches/
	catalogHistoryBatches: { body: F("limit:uint offset:uint") },
	// POST /api/catalog/history/batches/:id/revert/
	batchesIdRevert: { params: params("id") },
};
