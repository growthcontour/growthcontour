"use strict";
/**
 * Схеми маршрутів додаткових полів запису (routes/catalog/products/fields.js). Значення полів перевіряє controllers/fields.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/:id/fields/
	productsIdFields: { params: params("id") },
	// POST /api/catalog/products/:id/fields/save/
	idFieldsSave: { params: params("id"), body: F("values:obj", ["values"]) },
};
