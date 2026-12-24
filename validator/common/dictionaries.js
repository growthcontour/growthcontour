"use strict";
/**
 * Схеми маршрутів довідників модулів (routes/common/dictionaries.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/:module/settings/dicts/
	moduleSettingsDicts: { params: { type: "object", properties: { module: { type: "string", maxLength: 40, pattern: "^[a-z_-]+$" }, key: { type: "string", maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["module"] } },
	// POST /api/:module/settings/dicts/:key/list/
	dictsKeyList: { params: { type: "object", properties: { module: { type: "string", maxLength: 40, pattern: "^[a-z_-]+$" }, key: { type: "string", maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["module"] } },
	// POST /api/:module/settings/dicts/:key/save/
	dictsKeySave: { params: { type: "object", properties: { module: { type: "string", maxLength: 40, pattern: "^[a-z_-]+$" }, key: { type: "string", maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["module"] }, body: loose },
	// POST /api/:module/settings/dicts/:key/delete/
	dictsKeyDelete: { params: { type: "object", properties: { module: { type: "string", maxLength: 40, pattern: "^[a-z_-]+$" }, key: { type: "string", maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["module"] }, body: F("id:id", ["id"]) },
	// POST /api/:module/settings/dicts/:key/sort/
	dictsKeySort: { params: { type: "object", properties: { module: { type: "string", maxLength: 40, pattern: "^[a-z_-]+$" }, key: { type: "string", maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["module"] }, body: F("ids:ids", ["ids"]) },
};
