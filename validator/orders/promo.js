"use strict";
/**
 * Схеми маршрутів промокодів (routes/orders/promo.js). Умови промокоду перевіряє контролер.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/orders/promo/list/
	ordersPromoList: { body: F("search:str255 state:txt20 page:uint size:uint sort:any") },
	// POST /api/orders/promo/save/
	ordersPromoSave: { body: loose },
	// POST /api/orders/promo/generate/
	ordersPromoGenerate: { body: F("prefix:txt20 length:uint") },
	// POST /api/orders/promo/:id/get/
	promoIdGet: { params: params("id") },
	// POST /api/orders/promo/:id/uses/
	promoIdUses: { params: params("id") },
	// POST /api/orders/promo/:id/delete/
	promoIdDelete: { params: params("id") },
	// POST /api/orders/promo/lookup/
	ordersPromoLookup: { body: F("kind:str20 q:str255 ids:ids") },
};
