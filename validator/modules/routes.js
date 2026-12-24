"use strict";
/**
 * Схеми маршрутів керування модулями (routes/modules/modules.js): назва модуля — лише латиниця, цифри, "_" і "-".
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /api/modules/
	modulesPage: {  },
	// GET /api/modules/:name
	modulesNamePage: { params: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["name"] } },
	// POST /api/modules/:name/enable
	modulesNameEnable: { params: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["name"] } },
	// POST /api/modules/:name/disable
	modulesNameDisable: { params: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["name"] } },
	// POST /api/modules/:name/reload
	modulesNameReload: { params: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["name"] } },
	// POST /api/modules/:name/install
	modulesNameInstall: { params: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["name"] } },
	// POST /api/modules/:name/uninstall
	modulesNameUninstall: { params: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["name"] } },
};
