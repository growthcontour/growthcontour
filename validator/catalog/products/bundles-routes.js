"use strict";
/**
 * Схеми маршрутів комплектів (routes/catalog/products/bundles.js). Склад комплекту перевіряє контролер.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /catalog/products/:id/bundle/
	productsIdBundlePage: { params: params("id") },
	// POST /api/catalog/products/:id/bundle/get/
	idBundleGet: { params: params("id") },
	// POST /api/catalog/products/:id/bundle/variants/
	idBundleVariants: { params: params("id"), body: F("id_product:id", ["id_product"]) },
	// POST /api/catalog/products/:id/bundle/save/
	idBundleSave: { params: params("id"), body: loose },
};
