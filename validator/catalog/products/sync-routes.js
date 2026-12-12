"use strict";
/**
 * Схеми маршрутів синхронізації каталогу з сайтами (routes/catalog/products/sync.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/sync/integrations/
	productsSyncIntegrations: { body: F("") },
	// POST /api/catalog/products/sync/:id/settings/
	syncIdSettings: { params: params("id") },
	// POST /api/catalog/products/sync/:id/settings/save/
	idSettingsSave: { params: params("id"), body: loose },
	// POST /api/catalog/products/sync/:id/ping/
	syncIdPing: { params: params("id") },
	// POST /api/catalog/products/sync/:id/links/
	syncIdLinks: { params: params("id"), body: loose },
	// POST /api/catalog/products/sync/:id/links/add/
	idLinksAdd: { params: params("id"), body: loose },
	// POST /api/catalog/products/sync/:id/links/:linkId/delete/
	linksLinkidDelete: { params: params("id linkId") },
	// POST /api/catalog/products/sync/:id/match/
	syncIdMatch: { params: params("id"), body: F("apply:bool") },
	// POST /api/catalog/products/sync/:id/push/
	syncIdPush: { params: params("id"), body: F("force:bool") },
	// POST /api/catalog/products/sync/:id/log/
	syncIdLog: { params: params("id"), body: loose },
};
