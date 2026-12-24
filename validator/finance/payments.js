"use strict";
/** Схеми маршрутів "Фінанси → Платіжні інструкції" (routes/finance/payments.js); зміст і права перевіряє controllers/finance/payments.js. */
const { F } = require("../core");
const decimal = { type: ["string", "number"], maxLength: 40 };
const ids = { type: "array", minItems: 1, maxItems: 1000, items: { type: "integer", minimum: 1 } };
const meta = { type: "object", maxProperties: 20, additionalProperties: { type: ["string", "null"], maxLength: 140 } };

module.exports = {
	list: { body: F("id_organization:id? id_account:id? status:txt16 kind:txt16 from:date? to:date? q:txt64 page:uint") },
	byId: { body: F("id:id", ["id"]) },
	receivers: { body: F("id_organization:id q:str64", ["id_organization", "q"]) },
	save: {
		body: F(
			"id:id? id_account:id kind:str16 number:txt9 date_doc:date date_value:date? receiver_name:str255 receiver_code:txt64 receiver_account:str64 receiver_bank:txt255 receiver_bank_code:txt32 receiver_country:txt2 purpose:str420 id_supplier:id? id_client:id? id_employee:id? id_contract:id? id_cashflow_item:id?",
			["id_account", "date_doc", "receiver_name", "receiver_account", "purpose", "amount"],
			{ amount: decimal, meta }
		),
	},
	reopen: { body: F("id:id force:bool", ["id"]) },
	send: { body: F("force:bool", ["ids"], { ids: { ...ids, maxItems: 100 } }) },
	cancel: { body: F("id:id reason:str255 force:bool", ["id", "reason"]) },
	execute: { body: F("id:id date:date", ["id", "date"]) },
	ready: { body: F("", ["ids"], { ids }) },
	exportFile: { body: F("format:str32", ["ids", "format"], { ids }) },
};
