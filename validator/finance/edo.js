"use strict";
/** Схеми маршрутів "Фінанси → Електронні документи" (routes/finance/edo.js) */
const { F, s, params } = require("../core");

const ids = { type: "array", minItems: 1, maxItems: 100, items: { type: "integer", minimum: 1 } };
module.exports = {
	empty: { body: F("") },
	id: { body: F("id:id", ["id"]) },
	list: { body: F("direction:txt8 state:txt16 id_organization:id? from:date? to:date? q:txt64 page:uint") },
	file: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 }, kind: { enum: ["original", "archive"] } }, required: ["id", "kind"] } },
	reject: { body: F("id:id reason:str1000", ["id", "reason"]) },
	attach: { body: F("id:id signature:txt200000", ["id", "signature"]) },
	company: { body: F("id_connection:id code:str32", ["id_connection", "code"]) },
	session: { body: F("id_connection:id key:txt128", ["id_connection"]) },
	sign: { body: F("id_connection:id password:str255", ["id_connection", "password", "ids"], { ids }) },
	save: { body: F("id:id? provider:txt32 id_organization:id? name:txt128 cloud_key:txt128 date_from:date active:bool", ["date_from"], { cred: { type: "object", maxProperties: 10, additionalProperties: { type: "string", maxLength: 2000 } } }) },
};
