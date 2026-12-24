"use strict";
/**
 * Схеми маршрутів масових дій з товарами (routes/catalog/products/bulk.js). Склад завдання перевіряють validateBulk і validateJob.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/bulk/
	catalogProductsBulk: { body: loose },
	// GET /catalog/bulk/:id/
	catalogBulkIdPage: { params: params("id") },
	// POST /api/catalog/bulk/attribute-values/
	bulkAttributeValues: { body: F("id_attribute:id", ["id_attribute"]) },
	// POST /api/catalog/bulk/count/
	catalogBulkCount: { body: F("selection:obj") },
	// POST /api/catalog/bulk/preview/
	catalogBulkPreview: { body: loose },
	// POST /api/catalog/bulk/jobs/
	catalogBulkJobs: { body: loose },
	// POST /api/catalog/bulk/jobs/list/
	bulkJobsList: { body: F("kind:txt40 status:txt20 page:uint size:uint") },
	// POST /api/catalog/bulk/jobs/:id/
	bulkJobsId: { params: params("id") },
	// POST /api/catalog/bulk/jobs/:id/cancel/
	jobsIdCancel: { params: params("id") },
	// POST /api/catalog/bulk/jobs/:id/revert-at/
	idRevertAt: { params: params("id"), body: F("revert_at:dt") },
	// POST /api/catalog/bulk/jobs/:id/source/
	jobsIdSource: { params: params("id") },
	// POST /api/catalog/bulk/jobs/:id/template/
	jobsIdTemplate: { params: params("id"), body: F("on:bool") },
	// GET /catalog/bulk/:id/report.xlsx
	idReportXlsxPage: { params: params("id") },
	// POST /api/catalog/bulk/jobs/:id/resume/
	jobsIdResume: { params: params("id") },
	// POST /api/catalog/bulk/jobs/:id/revert/
	jobsIdRevert: { params: params("id") },
};
