"use strict";
/** Схеми спільних маршрутів додаткових полів (routes/fields/fields.js). Значення полів перевіряє controllers/fields/types.js. */
const { F, T, params } = require("../core");

const ENTITY = { type: "string", enum: ["order", "lead", "product", "contract", "project", "client", "deal"] };

module.exports = {
	record: { body: F("id:id", ["id", "entity"], { entity: ENTITY }) },
	save: { body: F("id:id values:obj", ["id", "entity", "values"], { entity: ENTITY }) },
	links: { body: F("field:id q:str100", ["entity", "field"], { entity: ENTITY }) },
	upload: { params: { type: "object", properties: { entity: ENTITY, id: T("id"), field: T("id") }, required: ["entity", "id", "field"] } },
	file: { params: { type: "object", properties: { code: { type: "string", pattern: "^[0-9a-f]{32}$" } }, required: ["code"] } },
};
