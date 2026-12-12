"use strict";
/**
 * Схеми маршрутів складів, місць зберігання й постачальників (routes/catalog/products/warehouses.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/warehouses/list/
	productsWarehousesList: { body: F("") },
	// POST /api/catalog/products/warehouses/:id/get/
	warehousesIdGet: { params: params("id") },
	// POST /api/catalog/products/warehouses/save/
	productsWarehousesSave: { body: F("id:id? data:obj descriptions:any force:bool") },
	// POST /api/catalog/products/warehouses/:id/default/
	warehousesIdDefault: { params: params("id") },
	// POST /api/catalog/products/warehouses/:id/delete/
	warehousesIdDelete: { params: params("id") },
	// POST /api/catalog/products/warehouses/:id/locations/list/
	idLocationsList: { params: params("id") },
	// POST /api/catalog/products/warehouses/:id/locations/save/
	idLocationsSave: { params: params("id"), body: F("id:id? data:obj descriptions:any force:bool") },
	// POST /api/catalog/products/warehouses/:id/locations/:lid/delete/
	locationsLidDelete: { params: params("id lid") },
	// POST /api/catalog/products/suppliers/list/
	productsSuppliersList: { body: F("search:str255 status:txt20 sort:any page:uint size:uint") },
	// POST /api/catalog/products/suppliers/options/
	productsSuppliersOptions: { body: F("search:str255") },
	// POST /api/catalog/products/suppliers/:id/get/
	suppliersIdGet: { params: params("id") },
	// POST /api/catalog/products/suppliers/save/
	productsSuppliersSave: { body: F("id:id? data:obj descriptions:any force:bool") },
	// POST /api/catalog/products/suppliers/:id/delete/
	suppliersIdDelete: { params: params("id") },
};
