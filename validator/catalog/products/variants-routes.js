"use strict";
/**
 * Схеми маршрутів варіантів товару (routes/catalog/products/variants.js). Склад варіантів перевіряє контролер.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /catalog/products/:id/variants/
	productsIdVariantsPage: { params: params("id") },
	// POST /api/catalog/products/:id/variants/get/
	idVariantsGet: { params: params("id") },
	// POST /api/catalog/products/:id/variants/axes/
	idVariantsAxes: { params: params("id"), body: loose },
	// POST /api/catalog/products/:id/variants/generate/
	idVariantsGenerate: { params: params("id"), body: loose },
	// POST /api/catalog/products/:id/variants/save/
	idVariantsSave: { params: params("id"), body: loose },
	// POST /api/catalog/products/:id/variants/delete/
	idVariantsDelete: { params: params("id"), body: F("ids:ids lock_token:txt128 version:uint?", ["ids"]) },
};
