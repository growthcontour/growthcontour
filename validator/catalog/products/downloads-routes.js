"use strict";
/**
 * Схеми маршрутів файлів для завантаження в товарі (routes/catalog/products/downloads.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /catalog/products/:id/downloads/
	productsIdDownloadsPage: { params: params("id") },
	// POST /api/catalog/products/:id/downloads/list/
	idDownloadsList: { params: params("id") },
	// POST /api/catalog/products/:id/downloads/upload/
	idDownloadsUpload: { params: params("id") },
	// POST /api/catalog/products/:id/downloads/save/
	idDownloadsSave: { params: params("id"), body: loose },
	// GET /catalog/products/:id/downloads/:did/file/
	downloadsDidFilePage: { params: params("id did") },
};
