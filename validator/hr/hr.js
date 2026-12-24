"use strict";
/** Схеми маршрутів кадрів (routes/hr/hr.js); зміст перевіряють controllers/hr/*. */
const { F } = require("../core");
const dec = { type: ["string", "number", "null"], maxLength: 40 };
const bool = { type: ["boolean", "integer", "null"] };
const data = {
	type: "object", additionalProperties: false,
	properties: {
		...F("employment_kind:str12 tab_number:txt32 term_to:date probation_to:date id_department:id? id_position:id? id_manager:id? id_schedule:id? pay_kind:str8 type:str32 place:txt255 purpose:txt500 reason:txt500 title:txt255 text:txt5000").properties,
		vacation_days: dec, rate: dec, pay_amount: dec, liable: bool,
	},
};

module.exports = {
	byId: { body: F("id:id", ["id"]) },
	list: { body: F("id_organization:id all:bool", ["id_organization"]) },
	year: { body: F("id_organization:id year:uint kind:str12 id_employee:id?", ["id_organization"]) },
	employee: { body: F("id:id? id_user:id? last_name:str100 first_name:str100 patronymic:txt100 gender:uint birth_date:date citizenship:txt2 tax_id:txt32 iban:txt42 bank_name:txt255 phone:txt32 email:txt255 address:txt500 note:txt1000", ["last_name", "first_name"]) },
	employment: { body: F("id:id vacation_opening_date:date", ["id"], { vacation_days: dec, vacation_opening: dec, liable: bool }) },
	order: { body: F("id:id? id_organization:id kind:str12 number:txt64 date_doc:date date_from:date date_to:date basis:txt500 id_employee:id? id_employment:id?", ["id_organization", "kind", "date_doc", "date_from"], { data }) },
	sheet: { body: F("id_organization:id period:str7 approved:bool", ["id_organization", "period"]) },
	days: { body: F("id_employment:id date_from:date date_to:date code:str32", ["id_employment", "date_from", "date_to", "code"], { hours: dec, night: dec, overtime: dec }) },
	absence: { body: F("id:id? id_employment:id type:str32 date_from:date date_to:date doc_number:txt64 note:txt500", ["id_employment", "type", "date_from", "date_to"]) },
	position: { body: F("id:id? name:str255 code:txt32 active:bool", ["name"]) },
	schedule: { body: F("id:id? name:str255 kind:str8 days:str1000 cycle_start:date active:bool", ["name", "kind", "days"]) },
	staffing: { body: F("id:id? id_organization:id date:date id_department:id? id_position:id? date_from:date date_to:date", ["id_organization"], { units: dec, pay_min: dec, pay_max: dec, allowance: dec }) },
	fileParams: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 }, fid: { type: "integer", minimum: 1 } }, required: ["id"] } },
	fileDelete: { body: F("id:id fid:id", ["id", "fid"]) },
	payrollSettings: { body: F("id_organization:id cost:str12 reserve:bool", ["id_organization", "cost"], { departments: { type: "array", maxItems: 1000, items: F("id:id cost:txt12", ["id"]) } }) },
	payrollItem: { body: F("id:id? id_employment:id type:str16 mode:str8 once:bool date_from:str7 date_to:txt7 payee:txt255 note:txt500", ["id_employment", "type", "date_from"], { amount: dec }) },
	person: { body: F("id_employment:id", ["id_employment"]) },
	fact: { body: F("id_employment:id code:str32 date_from:date date_to:date document:txt255", ["id_employment", "code", "date_from"], { value: dec }) },
	factDelete: { body: F("id_employment:id id:id", ["id_employment", "id"]) },
	history: { body: F("id_employment:id text:txt20000", ["id_employment"]) },
	payoutCreate: { body: F("id_organization:id period:str7 kind:str8 date:date", ["id_organization", "period", "kind", "date"]) },
	payout: { body: F("id:id date:date id_account:id?", ["id", "date"], { rows: { type: "array", maxItems: 10000, items: F("id:id deposited:bool", ["id"], { amount: dec }) } }) },
	payrollPrint: { query: { type: "object", properties: { doc: { enum: ["register", "slip", "card", "payout"] }, id: { type: "integer", minimum: 1 }, id_employment: { type: "integer", minimum: 1 }, year: { type: "integer", minimum: 2000, maximum: 2100 } }, required: ["doc"] } },
	empty: { body: F("") },
};
