"use strict";
/**
 * Схеми маршрутів опцій товарів (routes/catalog/products/options.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/options/dictionary/
	productsOptionsDictionary: { body: F("") },
	// POST /api/catalog/products/options/list/
	productsOptionsList: { body: F("") },
	// POST /api/catalog/products/options/:id/get/
	optionsIdGet: { params: params("id") },
	// POST /api/catalog/products/options/save/
	productsOptionsSave: { body: F("id:id? data:obj descriptions:any force:bool") },
	// POST /api/catalog/products/options/:id/delete/
	optionsIdDelete: { params: params("id") },
};
