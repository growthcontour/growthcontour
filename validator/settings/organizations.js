"use strict";
/**
 * Схеми маршрутів "Налаштування → Організації" (routes/settings/organizations.js).
 * Зміст (формати номерів, валюта, часовий пояс, зображення) глибше перевіряє controllers/organizations/organizations.js.
 */
const { F, params } = require("../core");

const identifier = F("id_identifier_type:id value:str64", ["id_identifier_type", "value"]);
const bank = F("id:id? account_number:str64 bank_name:txt255 bank_code:txt32 currency:txt3 purpose:txt255 is_default:bool active:bool", ["account_number"]);
const image = { type: "string", maxLength: 600000 };
const activity = F("code:str32 name:txt500 is_main:bool date_from:date date_to:date", ["code"]);
const responsible = F("id:id? role:str32 id_user:id? name:txt255 title:txt255 basis:txt255 tax_id:txt32 date_from:date date_to:date", ["role"]);
const certificate = F("id:id? owner_name:txt255 id_user:id? purpose:str16 serial:str128 issuer:txt255 owner_code:txt32 valid_from:date valid_to:date storage:str16 provider:txt64 note:txt500 active:bool", ["serial"]);

const org = F(
	"id:id? code:txt32 entity_type:str32 legal_form:txt16 country:txt2 name_full:txt500 name_short:str255 brand_name:txt255 status:str16 base_currency:str3 timezone:txt64 fiscal_year_start:uint " +
		"registration_date:date termination_date:date address_legal:txt500 address_actual:txt500 address_postal:txt500 address_tax:txt500 tax_authority_code:txt32 tax_authority_name:txt255 " +
		"phone:txt64 email:txt255 website:txt255 vat_registered:bool id_client:id? id_supplier:id? note:txt2000",
	["name_short", "base_currency"],
	{
		identifiers: { type: "array", maxItems: 30, items: identifier },
		banks: { type: "array", maxItems: 50, items: bank },
		images: { type: "object", additionalProperties: false, properties: { logo: image, stamp: image, signature: image } },
		activities: { type: "array", maxItems: 100, items: activity },
		responsibles: { type: "array", maxItems: 200, items: responsible },
		certificates: { type: "array", maxItems: 100, items: certificate },
	}
);

module.exports = {
	id: { params: params("id") },
	empty: { body: F("") },
	save: { body: org },
	byId: { body: F("id:id", ["id"]) },
	lookup: { body: F("country:str2 kind:str16 q:txt100", ["country", "kind"]) },
	parties: { body: F("q:str100", ["q"]) },
};
