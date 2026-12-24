"use strict";
/**
 * Схеми маршрутів посилань на завантаження з угод (routes/catalog/products/download-links.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/deals/:id/download-links/
	idDownloadLinks: { params: params("id") },
	// POST /api/deals/:id/download-links/create/
	downloadLinksCreate: { params: params("id"), body: F("id_item:id", ["id_item"]) },
	// POST /api/deals/:id/download-links/:linkId/regenerate/
	linksLinkidRegenerate: { params: params("id linkId") },
	// POST /api/deals/:id/download-links/:linkId/revoke/
	linksLinkidRevoke: { params: params("id linkId") },
	// GET /dl/:token
	dlTokenPage: { params: { type: "object", properties: { token: { type: "string", minLength: 10, maxLength: 300, pattern: "^[A-Za-z0-9._-]+$" } }, required: ["token"] } },
};
