"use strict";
/**
 * Схеми маршрутів обслуговування зображень (routes/catalog/products/images.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/images/status/
	productsImagesStatus: { body: F("") },
	// POST /api/catalog/products/images/run/
	productsImagesRun: { body: F("type:str40 kinds:strs codes:strs min_age_hours:uint? dry_run:bool") },
};
