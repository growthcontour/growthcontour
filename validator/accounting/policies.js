"use strict";
/**
 * Схеми маршрутів "Облік → Облікова політика" (routes/accounting/policies.js).
 * Значення параметрів і текстових положень перевіряє controllers/accounting/policies.js за схемою організації.
 */
const { F } = require("../core");

module.exports = {
	org: { body: F("id_organization:id", ["id_organization"]) },
	id: { body: F("id:id", ["id"]) },
	save: { body: F("id:id? id_organization:id? from:id? date_from:date order_number:txt64 order_date:date id_user_responsible:id? note:txt2000 settings:obj provisions:obj", ["date_from"]) },
	print: { query: F("id:id format:str8", ["id"]) },
};
