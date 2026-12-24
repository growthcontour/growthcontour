"use strict";
/**
 * Схеми маршрутів атрибутів, груп і наборів (routes/catalog/products/attributes.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/attributes/dictionary/
	productsAttributesDictionary: { body: F("") },
	// POST /api/catalog/products/attributes/groups/list/
	attributesGroupsList: { body: F("") },
	// POST /api/catalog/products/attributes/groups/:id/get/
	groupsIdGet: { params: params("id") },
	// POST /api/catalog/products/attributes/groups/save/
	attributesGroupsSave: { body: F("id:id? data:obj descriptions:any force:bool") },
	// POST /api/catalog/products/attributes/groups/:id/delete/
	groupsIdDelete: { params: params("id") },
	// POST /api/catalog/products/attributes/list/
	productsAttributesList: { body: F("") },
	// POST /api/catalog/products/attributes/:id/get/
	attributesIdGet: { params: params("id") },
	// POST /api/catalog/products/attributes/save/
	productsAttributesSave: { body: F("id:id? data:obj descriptions:any force:bool") },
	// POST /api/catalog/products/attributes/:id/delete/
	attributesIdDelete: { params: params("id"), body: F("force:bool") },
	// POST /api/catalog/products/attributes/sets/list/
	attributesSetsList: { body: F("") },
	// POST /api/catalog/products/attributes/sets/:id/get/
	setsIdGet: { params: params("id") },
	// POST /api/catalog/products/attributes/sets/save/
	attributesSetsSave: { body: F("id:id? data:obj descriptions:any force:bool") },
	// POST /api/catalog/products/attributes/sets/:id/default/
	setsIdDefault: { params: params("id") },
	// POST /api/catalog/products/attributes/sets/:id/delete/
	setsIdDelete: { params: params("id") },
};
