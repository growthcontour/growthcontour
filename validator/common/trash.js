"use strict";
/**
 * Схеми маршрутів кошика (routes/common/trash.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/trash/:type/list/
	trashTypeList: { params: { type: "object", properties: { type: { type: "string", minLength: 1, maxLength: 40, pattern: "^[a-z][a-z_]*$" } }, required: ["type"] }, body: loose },
	// POST /api/trash/:type/restore/
	trashTypeRestore: { params: { type: "object", properties: { type: { type: "string", minLength: 1, maxLength: 40, pattern: "^[a-z][a-z_]*$" } }, required: ["type"] }, body: F("id:id", ["id"]) },
	// POST /api/trash/:type/purge/
	trashTypePurge: { params: { type: "object", properties: { type: { type: "string", minLength: 1, maxLength: 40, pattern: "^[a-z][a-z_]*$" } }, required: ["type"] }, body: F("id:id", ["id"]) },
};
