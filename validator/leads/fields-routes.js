"use strict";
/**
 * Схеми маршрутів додаткових полів запису (routes/leads/fields.js). Значення полів перевіряє controllers/fields.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/leads/:id/fields/
	leadsIdFields: { params: params("id") },
	// POST /api/leads/:id/fields/save/
	idFieldsSave: { params: params("id"), body: F("values:obj", ["values"]) },
};
