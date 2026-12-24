"use strict";
/**
 * Схеми маршрутів "Фінанси → Гроші" (routes/finance/money.js).
 * Суми — рядки або числа (точна арифметика, helpers/money); зміст і зв'язки перевіряє controllers/finance/money.js.
 */
const { F } = require("../core");

const decimal = { type: ["string", "number", "null"], maxLength: 40 };

module.exports = {
	cash: { body: F("from:date to:date") },
	empty: { body: F("") },
	byId: { body: F("id:id", ["id"]) },
	accountsList: { body: F("active_only:bool as_of:date id_organization:id?") },
	account: {
		body: F(
			"id:id? id_organization:id type:str16 code:txt32 name:str255 currency:str3 id_bank_account:id? id_user:id? opening_date:date fee_from:date active:bool sort_order:uint note:txt500 methods:ids",
			["id_organization", "type", "name", "currency"],
			{ opening_balance: decimal, cash_limit: decimal, fee_percent: decimal, fee_fixed: decimal }
		),
	},
	item: { body: F("id:id? id_parent:id? code:str32 name:str255 direction:str4 activity:str16 active:bool sort_order:uint", ["code", "name", "direction", "activity"]) },
	list: { body: F("id_organization:id? id_account:int type:txt16 status:txt8 id_cashflow_item:id? from:date to:date q:txt64 entity:txt32 id_entity:id? id_contract:id? page:uint limit:uint") },
	create: {
		body: F(
			"type:str16 op_date:dt id_account:id id_account_to:id? id_cashflow_item:id? id_client:id? id_supplier:id? id_employee:id? counterparty:txt255 entity:txt32 id_entity:id? id_contract:id? description:txt1000",
			["type", "id_account", "amount"],
			{ amount: decimal, amount_to: decimal }
		),
	},
	update: { body: F("id:id op_date:dt id_account:id? id_cashflow_item:id? id_contract:id? counterparty:txt255 description:txt1000", ["id"], { amount: decimal, amount_to: decimal }) },
	void: { body: F("id:id reason:txt255", ["id"]) },
	assign: { body: F("ids:ids id_account:id", ["ids", "id_account"]) },
};
