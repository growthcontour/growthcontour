"use strict";
/**
 * Схеми маршрутів картки й списку лідів (routes/leads/leads.js). Фільтри списку розбирає leadsWhere.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /leads/:id/
	leadsIdPage: { params: params("id") },
	// POST /api/leads/:id/save/
	leadsIdSave: { params: params("id"), body: F("changes:obj tags:arr date_edit:txt40 force:bool") },
	// PATCH /api/leads/:id/field/
	leadsIdField: { params: params("id"), body: F("field:str64 value:any", ["field"]) },
	// POST /api/leads/:id/risk/
	leadsIdRisk: { params: params("id") },
	// POST /api/leads/:id/history/
	leadsIdHistory: { params: params("id") },
	// POST /api/leads/ui-settings/get/
	uiSettingsGet: { body: F("") },
	// POST /api/leads/ui-settings/save/
	uiSettingsSave: { body: loose },
	// POST /api/leads/list/
	leadsList: { body: loose },
	// POST /api/leads/list-filters/
	leadsListFilters: { body: F("") },
	// POST /api/leads/:id/delete/
	leadsIdDelete: { params: params("id") },
};
