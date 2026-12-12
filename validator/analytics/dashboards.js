"use strict";
/**
 * Схеми маршрутів дашбордів (routes/analytics/dashboards/dashboards.js). Конфігурацію віджетів перевіряє dash.cleanWidget.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /analytics/dashboards/
	analyticsDashboardsPage: { query: F("id:uint?") },
	// POST /api/analytics/dashboards/list/
	analyticsDashboardsList: { body: F("") },
	// POST /api/analytics/dashboards/get/
	analyticsDashboardsGet: { body: F("id:id", ["id"]) },
	// POST /api/analytics/dashboards/save/
	analyticsDashboardsSave: { body: loose },
	// POST /api/analytics/dashboards/delete/
	analyticsDashboardsDelete: { body: F("id:id", ["id"]) },
	// POST /api/analytics/dashboards/template/
	analyticsDashboardsTemplate: { body: F("") },
	// POST /api/analytics/dashboards/data/
	analyticsDashboardsData: { body: F("widget:obj", ["widget"]) },
	// POST /api/analytics/dashboards/values/
	analyticsDashboardsValues: { body: F("dataset:str64 dim:str64", ["dataset", "dim"]) },
};
