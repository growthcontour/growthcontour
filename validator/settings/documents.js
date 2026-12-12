"use strict";
/**
 * Схеми маршрутів налаштувань документів: шаблони, нумерація, реквізити (routes/settings/documents/documents.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/settings/documents/data/
	settingsDocumentsData: { body: loose },
	// POST /api/settings/documents/template/preview/
	documentsTemplatePreview: { body: loose },
	// POST /api/settings/documents/template/save/
	documentsTemplateSave: { body: F("type:str40 html:str500000 css:txt200000", ["type"]) },
	// POST /api/settings/documents/template/reset/
	documentsTemplateReset: { body: loose },
	// POST /api/settings/documents/numbering/save/
	documentsNumberingSave: { body: loose },
	// POST /api/settings/documents/brand/save/
	documentsBrandSave: { body: loose },
};
