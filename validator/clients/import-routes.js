"use strict";
/**
 * Схеми маршрутів імпорту клієнтів (routes/clients/import.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/clients/import/:id/start/
	importIdStart: { params: params("id"), body: F("options:obj?") },
	// POST /api/clients/import/:id/status/
	importIdStatus: { params: params("id") },
	// POST /api/clients/import/:id/cancel/
	importIdCancel: { params: params("id") },
};
