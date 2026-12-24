"use strict";
/**
 * Схеми маршрутів "Фінанси → Підзвітні кошти" (routes/finance/imprest.js).
 * Суми — рядки або числа (точна арифметика); зміст і права перевіряє controllers/finance/imprest.js.
 */
const { F, params } = require("../core");

const decimal = { type: ["string", "number", "null"], maxLength: 40 };
const line = F("id:id? line_date:date id_cashflow_item:id? description:txt500 id_supplier:id? counterparty:txt255 document:txt128", ["line_date", "amount"], { amount: decimal });

module.exports = {
	id: { params: params("id") },
	receipt: { params: params("id lid") },
	empty: { body: F("") },
	byId: { body: F("id:id", ["id"]) },
	reports: { body: F("status:txt16 id_account:id?") },
	issue: { body: F("id_account_from:id id_employee:id op_date:date purpose:txt500", ["id_account_from", "id_employee", "amount"], { amount: decimal }) },
	settle: { body: F("id_account:id id_account_other:id direction:str16 op_date:date description:txt500", ["id_account", "id_account_other", "direction", "amount"], { amount: decimal }) },
	limit: { body: F("id:id", ["id"], { limit: decimal }) },
	settings: { body: F("report_days:uint", ["report_days"], { limit: decimal }) },
	save: {
		body: F("id:id? id_account:id? id_organization:id? id_employee:id? currency:txt3 report_date:date purpose:txt500", [], { lines: { type: "array", maxItems: 300, items: line } }),
	},
	suppliers: { body: F("q:str100", ["q"]) },
	reject: { body: F("id:id reason:str500", ["id", "reason"]) },
};
