"use strict";
/**
 * Схеми маршрутів "Облік → Нормативні параметри" (routes/accounting/params.js); зміст перевіряє controllers/accounting/params.js.
 */
const { F } = require("../core");

const anyValue = { type: ["string", "number", "boolean", "array", "object"] };
module.exports = {
	list: { body: F("country:txt2 q:txt100 date:date") },
	byId: { body: F("id:id", ["id"]) },
	save: { body: F("id:id? code:str64 country:txt2 type:str8 currency:txt3 name:str255 description:txt2000 source:txt500", ["code", "type", "name"]) },
	value: { body: F("id:id? id_param:id date_from:date note:txt500", ["id_param", "date_from", "value"], { value: anyValue }) },
	valueDelete: { body: F("id:id id_param:id", ["id", "id_param"]) },
	test: { body: F("expression:str4000 vars:txt20000 date:date id_organization:id? country:txt2", ["expression"]) },
};
