"use strict";
/**
 * Схеми маршрутів налаштувань лідів: стадії, розподіл, сповіщення, оцінювання (routes/leads/settings.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /leads/settings/stages/
	leadsSettingsStagesPage: { query: F("pipeline:uint?") },
	// POST /api/leads/settings/stages/
	leadsSettingsStages: { body: F("pipeline:uint?") },
	// POST /api/leads/settings/stages/save/
	settingsStagesSave: { body: F("pipeline:uint? stages:arr") },
	// POST /api/leads/settings/routing/list/
	settingsRoutingList: { body: F("") },
	// POST /api/leads/settings/routing/save/
	settingsRoutingSave: { body: loose },
	// POST /api/leads/settings/routing/delete/
	settingsRoutingDelete: { body: F("id:id", ["id"]) },
	settingsDedupeSave: { body: F("enabled:bool window_days:uint") },
	// POST /api/leads/settings/notify/recipients/
	settingsNotifyRecipients: { body: F("") },
	// POST /api/leads/settings/notify/save/
	settingsNotifySave: { body: loose },
	// POST /api/leads/settings/scoring/list/
	settingsScoringList: { body: F("") },
	// POST /api/leads/settings/scoring/save/
	settingsScoringSave: { body: loose },
	// POST /api/leads/settings/scoring/delete/
	settingsScoringDelete: { body: F("id:id", ["id"]) },
};
