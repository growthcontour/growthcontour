"use strict";
/**
 * Схеми маршрутів додаткових полів (routes/settings/fields/fields.js). Опис поля перевіряє controllers/fields.
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/settings/fields/data/
	settingsFieldsData: { body: loose },
	// POST /api/settings/fields/save/
	settingsFieldsSave: { body: loose },
	// POST /api/settings/fields/delete/
	settingsFieldsDelete: { body: loose },
	// POST /api/settings/fields/reorder/
	settingsFieldsReorder: { body: loose },
	// POST /api/fields/columns/
	fieldsColumns: { body: loose },
	// POST /api/fields/values/
	fieldsValues: { body: loose },
};
