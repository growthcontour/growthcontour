"use strict";
/**
 * Схеми маршрутів "Облік → Основні засоби і НМА" (routes/accounting/assets.js); зміст перевіряє controllers/accounting/assets.js.
 */
const { F } = require("../core");

const num = { type: ["string", "number", "null"], maxLength: 40 };
module.exports = {
	list: { body: F("id_organization:id? status:txt16 kind:txt16 id_department:id? search:txt100") },
	id: { body: F("id:id", ["id"]) },
	save: {
		body: F(
			"id:id? id_organization:id? kind:str16 code:txt32 name:str255 group_name:txt128 serial:txt128 id_department:id? id_employee:id? id_supplier:id? date_acquired:date method:str16 purpose:txt16 account:txt16 formula:txt2000 depreciation_start:str16 is_opening:bool note:txt1000",
			["kind", "name", "method", "depreciation_start", "cost"],
			{ cost: num, salvage: num, rate: num, units_total: num, opening_accumulated: num, useful_months: { type: ["integer", "string", "null"], maxLength: 5 }, opening_months: { type: ["integer", "string", "null"], maxLength: 5 } }
		),
	},
	service: { body: F("id:id date:date", ["id", "date"]) },
	event: { body: F("id_asset:id type:str16 date:date id_department_to:id? id_employee_to:id? note:txt500", ["id_asset", "type", "date"], { amount: num, units: num, proceeds: num }) },
	runs: { body: F("id_organization:id", ["id_organization"]) },
	fileParams: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 }, fid: { type: "integer", minimum: 1 } }, required: ["id"] } },
	fileDelete: { body: F("id:id fid:id", ["id", "fid"]) },
	care: { body: F("id_asset:id? id_organization:id? status:txt16") },
	careSave: { body: F("id:id? id_asset:id? kind:str16 title:str255 date_plan:date id_supplier:id? id_responsible:id? note:txt1000", ["kind", "title", "date_plan"], { period_months: { type: ["integer", "string", "null"], maxLength: 4 } }) },
	careDone: { body: F("id:id date:date id_supplier:id? note:txt1000", ["id", "date"], { amount: num }) },
	useList: { body: F("id_organization:id? id_department:id? id_employee:id? search:txt100 all:bool") },
	useMove: { body: F("id:id type:str16 date:date id_employee:id? id_department:id? reason:txt500", ["id", "type", "date", "qty"], { qty: num }) },
	run: { body: F("id_organization:id period:str7 preview:bool", ["id_organization", "period"]) },
};
