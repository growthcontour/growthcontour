"use strict";
/**
 * Схеми маршрутів вибору товару (routes/catalog/products/picker.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/picker/search/
	productsPickerSearch: { body: F("search:str255 exclude:any limit:uint") },
	// POST /api/catalog/products/picker/:id/
	productsPickerId: { params: params("id") },
};
