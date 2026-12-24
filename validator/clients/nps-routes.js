"use strict";
/**
 * Схеми маршрутів NPS: публічна відповідь за токеном і налаштування (routes/clients/nps.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/clients/nps/
	clientsNps: { body: loose },
	// POST /api/clients/nps/save/
	clientsNpsSave: { body: loose },
	// POST /api/clients/:id/nps/
	clientsIdNps: { params: params("id") },
};
