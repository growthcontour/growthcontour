"use strict";
/**
 * Схеми маршрутів збережених фільтрів (routes/common/saved-filters.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/saved-filters/:page/
	savedFiltersPage: { params: { type: "object", properties: { page: { type: "string", enum: ["clients", "orders", "leads"] } }, required: ["page"] } },
	// POST /api/saved-filters/:page/save/
	filtersPageSave: { params: { type: "object", properties: { page: { type: "string", enum: ["clients", "orders", "leads"] } }, required: ["page"] }, body: loose },
	// POST /api/saved-filters/:page/delete/
	filtersPageDelete: { params: { type: "object", properties: { page: { type: "string", enum: ["clients", "orders", "leads"] } }, required: ["page"] }, body: F("id:id", ["id"]) },
};
