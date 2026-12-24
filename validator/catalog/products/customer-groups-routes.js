"use strict";
/**
 * Схеми маршрутів груп покупців, цін і розкладу цін (routes/catalog/products/customer-groups.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/customer-groups/list/
	customerGroupsList: { body: F("") },
	// POST /api/catalog/products/customer-groups/options/
	customerGroupsOptions: { body: F("") },
	// POST /api/catalog/products/customer-groups/:id/get/
	groupsIdGet: { params: params("id") },
	// POST /api/catalog/products/customer-groups/save/
	customerGroupsSave: { body: F("id:id? data:obj descriptions:any force:bool") },
	// POST /api/catalog/products/customer-groups/:id/default/
	groupsIdDefault: { params: params("id") },
	// POST /api/catalog/products/customer-groups/:id/delete/
	groupsIdDelete: { params: params("id") },
	// POST /api/catalog/products/:id/price/
	productsIdPrice: { params: params("id"), body: F("id_customer_group:uint? id_variant:uint? qty:num? at:dt") },
	// POST /api/catalog/products/:id/price-schedule/list/
	priceScheduleList: { params: params("id") },
	// POST /api/catalog/products/:id/price-schedule/save/
	priceScheduleSave: { params: params("id"), body: F("data:obj", ["data"]) },
	// POST /api/catalog/products/:id/price-schedule/:sid/cancel/
	scheduleSidCancel: { params: params("id sid") },
};
