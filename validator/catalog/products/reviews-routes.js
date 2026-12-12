"use strict";
/**
 * Схеми маршрутів відгуків (routes/catalog/products/reviews.js). Модерацію й картку відгуку глибше перевіряє validator/catalog/products/reviews.js.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /catalog/reviews/
	catalogReviewsPage: { query: F("product:uint?") },
	// POST /api/catalog/products/reviews/list/
	productsReviewsList: { body: F("search:str255 status:txt20 rating:uint? site:uint? source:txt40 id_product:uint? id_client:uint? no_reply:bool unmatched:bool sort:txt40 dir:txt4 page:uint size:uint") },
	// POST /api/catalog/products/reviews/:id/get/
	reviewsIdGet: { params: params("id") },
	// POST /api/catalog/products/reviews/save/
	productsReviewsSave: { body: F("id:id? data:obj") },
	// POST /api/catalog/products/reviews/moderate/
	productsReviewsModerate: { body: F("ids:ids status:str20") },
	// POST /api/catalog/products/reviews/:id/assign/
	reviewsIdAssign: { params: params("id"), body: F("id_product:id", ["id_product"]) },
	// POST /api/catalog/products/reviews/delete/
	productsReviewsDelete: { body: F("ids:ids", ["ids"]) },
	// POST /api/catalog/products/reviews/sync/
	productsReviewsSync: { body: F("") },
	// POST /api/catalog/products/reviews/sync/state/
	reviewsSyncState: { body: F("") },
};
