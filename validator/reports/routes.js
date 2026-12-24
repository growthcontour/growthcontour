"use strict";
/**
 * Схеми маршрутів звітів (routes/reports/reports.js). Параметри звіту перевіряє controllers/reports.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/reports/jobs/
	reportsJobs: { body: loose },
	// POST /api/reports/create/
	reportsCreate: { body: loose },
	// POST /api/reports/jobs/:id/preview/
	jobsIdPreview: { params: params("id") },
	// POST /api/reports/jobs/:id/repeat/
	jobsIdRepeat: { params: params("id") },
	// POST /api/reports/jobs/:id/delete/
	jobsIdDelete: { params: params("id") },
	// Збережені звіти
	presets: { body: F("") },
	presetId: { body: F("id:id", ["id"]) },
	presetSave: { body: F("id:id? report:str48 name:txt255 format:str8 is_shared:bool params:obj", ["report", "name"], { schedule: { anyOf: [{ type: "null" }, F("freq:str16 hour:uint weekday:uint day:uint emails:txt2000", ["freq"])] } }) },
	// GET /api/reports/jobs/:id/download/
	jobsIdDownloadPage: { params: params("id") },
};
