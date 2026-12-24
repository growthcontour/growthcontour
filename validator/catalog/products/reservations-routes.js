"use strict";
/**
 * Схеми маршрутів резервів (routes/catalog/products/reservations.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /catalog/stock/reservations/
	catalogStockReservationsPage: { query: F("id_product:uint?") },
	// POST /api/catalog/products/reservations/list/
	productsReservationsList: { body: F("search:str255 id_product:uint? id_warehouse:uint? ref_type:txt40 expired:bool sort:any page:uint size:uint") },
	// POST /api/catalog/products/reservations/:id/release/
	reservationsIdRelease: { params: params("id"), body: F("comment:txt2000") },
	// POST /api/catalog/products/reservations/release-ref/
	reservationsReleaseRef: { body: F("ref_type:str40 ref_id:id", ["ref_type", "ref_id"]) },
};
