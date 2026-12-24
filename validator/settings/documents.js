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
	templateId: { body: F("id:id", ["id"]) },
	templateVersion: { body: F("id:id version:id", ["id", "version"]) },
	templatePreview: { body: F("type:str40 name:txt255 html:str500000 css:txt200000 format:txt20 entity:txt20 id_order:uint?", ["type", "html"]) },
	templateSave: { body: F("id:id? version:uint? type:str40 name:txt255 html:str500000 css:txt200000 format:txt20 iso:txt8 id_organization:id? entity:txt20 active:bool is_default:bool", ["type", "html"]) },
	// POST /api/settings/documents/numbering/save/
	documentsNumberingSave: { body: loose },
};
