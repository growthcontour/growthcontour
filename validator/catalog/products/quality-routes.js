"use strict";
/**
 * Схеми маршрутів якості каталогу (routes/catalog/products/quality.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/quality/summary/
	productsQualitySummary: { body: F("") },
	// POST /api/catalog/products/quality/duplicates/
	productsQualityDuplicates: { body: F("type:txt40 limit:uint") },
	// POST /api/catalog/products/quality/duplicates/ignore/
	qualityDuplicatesIgnore: { body: F("ids:ids", ["ids"]) },
	// POST /api/catalog/products/quality/recalc/
	productsQualityRecalc: { body: F("") },
};
