"use strict";
/**
 * Схеми маршрутів мов каталогу (routes/catalog/products/languages.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/languages/list/
	productsLanguagesList: { body: F("") },
	// POST /api/catalog/products/languages/save/
	productsLanguagesSave: { body: loose },
	// POST /api/catalog/products/languages/:id/primary/
	languagesIdPrimary: { params: params("id") },
	// POST /api/catalog/products/languages/:id/delete/
	languagesIdDelete: { params: params("id") },
};
