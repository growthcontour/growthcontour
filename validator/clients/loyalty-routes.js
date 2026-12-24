"use strict";
/**
 * Схеми маршрутів програми лояльності (routes/clients/loyalty.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/clients/loyalty/
	clientsLoyalty: { body: F("") },
	// POST /api/clients/loyalty/save/
	clientsLoyaltySave: { body: loose },
	// POST /api/clients/:id/loyalty/
	clientsIdLoyalty: { params: params("id") },
	// POST /api/clients/:id/loyalty/adjust/
	idLoyaltyAdjust: { params: params("id"), body: F("points:int note:txt1000 id_order:id?", ["points"]) },
	// POST /api/clients/:id/loyalty/redeemable/
	idLoyaltyRedeemable: { params: params("id"), body: F("currency:uint? goods:num?") },
};
