"use strict";
/**
 * Схеми маршрутів аналітики (routes/analytics/index/analytics.js): дані розділів, маркетинг, плани, конверсії.
 */
const { F, R, params } = require("../core");

const FILTERS = "date_from:date date_to:date granularity:txt20 id_integration:any integrations:strs split_by_integration:bool group:txt40";
const name = { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 64, pattern: "^[a-z0-9_-]+$" } }, required: ["name"] };

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	data: { params: name, body: F(FILTERS + " fresh:bool metric:txt40 limit:uint") },
	filters: { body: F(FILTERS + " metric:txt40 limit:uint") },
	export: { query: F("date_from:date date_to:date granularity:txt20 id_integration:txt20 integrations:txt2000 split_by_integration:bool") },
	marketing: { body: F(FILTERS + " revenue:any spend:any") },
	spendSave: { body: F("", [], { rows: { type: "array", maxItems: 2000, items: { type: "object", maxProperties: 20 } } }) },
	plans: { body: F("period:txt20 days:uint elapsed:uint") },
	plansSave: { body: F("period:str20", ["period"], { items: { type: "array", maxItems: 2000, items: { type: "object", maxProperties: 20 } } }) },
	plansCopy: { body: F("period:str20", ["period"]) },
	convLog: { body: F("platform:txt20 status:txt20") },
	convSave: { body: F("google:obj? meta:obj? trigger:any") },
	convTest: { body: F("platform:str20", ["platform"]) },
	convRetry: { body: F("ids:ids", ["ids"]) },
};
