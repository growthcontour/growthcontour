"use strict";
/**
 * Схеми маршрутів автоматизацій (routes/settings/automations/automations.js). Граф сценарію перевіряє рушій.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /settings/automations/
	settingsAutomationsPage: { query: F("entity:txt40 id:id?") },
	// POST /api/settings/automations/list/
	settingsAutomationsList: { body: F("") },
	// POST /api/settings/automations/get/
	settingsAutomationsGet: { body: F("id:id", ["id"]) },
	// POST /api/settings/automations/save/
	settingsAutomationsSave: { body: loose },
	// POST /api/settings/automations/template/
	settingsAutomationsTemplate: { body: F("key:str64", ["key"]) },
	// POST /api/settings/automations/versions/
	settingsAutomationsVersions: { body: F("id:id", ["id"]) },
	// POST /api/settings/automations/version/
	settingsAutomationsVersion: { body: F("id:id id_version:id", ["id", "id_version"]) },
	// POST /api/settings/automations/dry-run/
	automationsDryRun: { body: loose },
	// POST /api/settings/automations/status/
	settingsAutomationsStatus: { body: F("id:id status:any", ["id"]) },
	// POST /api/settings/automations/run/stop/ | run/retry/
	automationsRunStop: { body: F("id:id", ["id"]) },
	// POST /api/settings/automations/delete/
	settingsAutomationsDelete: { body: F("id:id", ["id"]) },
};
