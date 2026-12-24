"use strict";
/** Схеми маршрутів закупівель (routes/purchasing/purchasing.js); зміст перевіряють контролери controllers/purchasing. */
const { F, params } = require("../core");

const decimal = { type: ["string", "number", "null"], maxLength: 40 };
const rows = (max, item) => ({ type: "array", maxItems: max, items: item });
const line = F("id:id? id_product:id? id_variant:uint name:txt255 unit:txt32 id_supplier:id? note:txt500", ["name", "qty"], { qty: decimal, price: decimal });

module.exports = {
	id: { params: params("id") },
	byId: { body: F("id:id", ["id"]) },
	list: { body: F("id_organization:id? status:txt16 q:txt64 mine:bool page:uint") },
	save: { body: F("id:id? version:uint id_organization:id id_department:id? id_warehouse:id? id_cashflow_item:id? need_date:date currency:str3 purpose:txt1000", ["id_organization", "need_date", "currency", "items"], { items: rows(500, line) }) },
	status: { body: F("id:id status:str16", ["id", "status"]) },
	needs: { body: F("id_organization:id? id_requisition:id?") },
	products: { body: F("q:txt100", ["q"]) },
	settings: { body: F("budget_check:str8 bill_check:str8 weights:obj", [], { tolerance: decimal }) },
	orders: { body: F("id_warehouse:id?", ["lines"], { lines: rows(500, F("id:id id_supplier:id?", ["id"], { qty: decimal })) }) },
	fromNeeds: { body: F("", ["lines"], { lines: rows(500, F("id:id", ["id"], { qty: decimal })) }) },
	rfqSave: {
		body: F("id:id? version:uint id_organization:id id_warehouse:id? currency:str3 with_vat:bool deadline:date need_date:date comment:txt2000", ["id_organization", "currency", "items"], {
			items: rows(500, line),
			suppliers: rows(50, { type: "integer", minimum: 1, maximum: 4294967295 }),
		}),
	},
	quote: {
		body: F("id:id status:str16 currency:str3 prices_with_vat:bool valid_until:date document:txt128 note:txt1000", ["id", "status", "currency"], {
			vat_rate: decimal, delivery_cost: decimal, delivery_days: decimal, payment_days: decimal, prepay_percent: decimal,
			quotes: rows(500, F("id_item:id note:txt255", ["id_item"], { price: decimal, qty_available: decimal })),
		}),
	},
	send: { body: F("id:id", ["id", "to"], { to: rows(50, F("id:id email:txt254", ["id", "email"])) }) },
	billList: { body: F("id_organization:id? id_supplier:id? id_po:id? status:txt16 q:txt64 page:uint") },
	billSave: { body: F("id:id? id_edo:id? version:uint id_organization:id id_supplier:id? id_po:id? id_requisition:id? id_contract:id? id_cashflow_item:id? number:txt64 date_doc:date due_date:date currency:str3 purpose:txt500 note:txt1000", ["id_organization", "date_doc", "currency"], { net: decimal, vat: decimal }) },
	prefill: { body: F("id_po:id? id_requisition:id? id_edo:id?") },
	pay: { body: F("id:id id_account:id? date_doc:date receiver_name:txt255 receiver_code:txt64 receiver_account:txt64 receiver_bank:txt255 receiver_bank_code:txt32 receiver_country:txt2 purpose:txt420", ["id"], { amount: decimal }) },
	link: { body: F("id:id id_operation:id", ["id", "id_operation"], { amount: decimal }) },
	unlink: { body: F("id_link:id", ["id_link"]) },
	resolve: { body: F("id:id resolution:txt12 note:txt500", ["id"]) },
	finish: { body: F("id:id version:uint note:txt500", ["id", "version"]) },
	rating: { body: F("from:date to:date") },
	award: { body: F("id:id version:uint id_warehouse:id?", ["id", "version", "picks"], { picks: rows(5000, F("id_item:id id:id", ["id_item", "id"], { qty: decimal })) }) },
};
