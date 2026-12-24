"use strict";
/**
 * Схеми маршрутів категорій і брендів (routes/catalog/products/categories.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/categories/tree/
	productsCategoriesTree: { body: F("") },
	// POST /api/catalog/products/categories/:id/get/
	categoriesIdGet: { params: params("id") },
	// POST /api/catalog/products/categories/save/
	productsCategoriesSave: { body: F("id:id? data:obj descriptions:any force:bool") },
	// POST /api/catalog/products/categories/:id/move/
	categoriesIdMove: { params: params("id"), body: F("id_parent:uint? order:ids") },
	// POST /api/catalog/products/categories/:id/delete/
	categoriesIdDelete: { params: params("id") },
	// POST /api/catalog/products/brands/list/
	productsBrandsList: { body: loose },
	// POST /api/catalog/products/brands/options/
	productsBrandsOptions: { body: F("search:str255") },
	// POST /api/catalog/products/brands/:id/get/
	brandsIdGet: { params: params("id") },
	// POST /api/catalog/products/brands/save/
	productsBrandsSave: { body: F("id:id? data:obj descriptions:any force:bool") },
	// POST /api/catalog/products/brands/:id/delete/
	brandsIdDelete: { params: params("id") },
};
