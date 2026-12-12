"use strict";
/**
 * Схеми маршрутів журналу дій (routes/common/audit.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/audit/list/
	auditList: { body: loose },
	// POST /api/audit/changes/
	auditChanges: { body: loose },
};
