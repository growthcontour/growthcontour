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
	auditChanges: {
		body: F("group:txt32 entity:txt64 key:txt100 id_user:id? source:txt16 action:txt1 from:date to:date page:uint size:uint"),
	},
	// POST /api/<section>/:id/trail/ — історія змін картки
	cardTrail: { params: params("id"), body: F("page:uint size:uint") },
	// POST /api/audit/changes/:id/revert/
	auditRevert: { params: params("id"), body: F("force:bool") },
};
