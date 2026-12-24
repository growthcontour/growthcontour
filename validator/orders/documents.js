"use strict";
/**
 * Схеми маршрутів документів замовлень (routes/orders/documents.js), повернень і відшкодувань (routes/orders/stock.js).
 */
const { F, R, params } = require("../core");

const type = { type: "string", minLength: 1, maxLength: 40, pattern: "^[a-z0-9_-]+$" };
const lines = { type: "array", maxItems: 500, items: { type: "object", maxProperties: 30 } };
const REG = "q:str255 type:txt40 status:txt20 from:date to:date page:uint size:uint";

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	idDid: { params: params("id did") },
	idRid: { params: params("id rid") },
	printMany: { params: { type: "object", properties: { type }, required: ["type"] }, query: F("ids:str2000 template:uint") },
	printOne: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 }, type }, required: ["id", "type"] }, query: F("template:uint") },
	registry: { body: F(REG) },
	registryCsv: { query: F(REG) },
	issue: R("id", "type:str40 template:uint?", ["type"]),
	docCorrect: R("id did", "reason:str500", ["reason"]),
	docSigned: R("id did", "date:date", ["date"]),
	edoForm: { params: params("id did") },
	edoSend: R("id did", "id_connection:id code:str32 email:str500 first:txt16 their_sign:bool", ["id_connection", "code", "email"]),
	send: R("id did", "to:str1000 subject:txt500 message:txt20000 sign:bool"),
	sign: { params: { type: "object", properties: { token: { type: "string", pattern: "^[a-f0-9]{32}$" } }, required: ["token"] } },
	signPost: {
		params: { type: "object", properties: { token: { type: "string", pattern: "^[a-f0-9]{32}$" } }, required: ["token"] },
		body: F("action:txt20 name:txt255 agree:bool signature:txt600000 reason:txt2000"),
	},
	// Склад, повернення, відшкодування
	map: R("id", "id_item:id id_product:id id_variant:id? remember:bool", ["id_item", "id_product"]),
	warehouse: R("id", "id_warehouse:id", ["id_warehouse"]),
	refundCreate: R("id", "amount:num? reason:txt2000 restock:bool shipping:any transaction_id:txt255", [], { items: lines }),
	returnCreate: R("id", "type:txt20 reason:txt2000 comment:txt5000 ttn:txt64", [], { items: lines }),
	returnUpdate: R("id rid", "to:txt40 comment:txt5000 conditions:any ttn:txt64"),
	returnRefund: R("id rid", "amount:num? shipping:any transaction_id:txt255"),
	returnExchange: R("id rid", "shipping:any", [], { items: lines }),
	returnsList: { body: F("q:str255 status:txt20 type:txt20 reason:txt64 from:date to:date page:uint size:uint") },
};
