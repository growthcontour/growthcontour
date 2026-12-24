"use strict";
/**
 * Схеми маршрутів клієнтів (routes/clients/clients.js) для validator/core.js.
 * Значення з довідників (типи контактів, адрес, стадії, менеджери) і бізнес-правила перевіряють контролери;
 * тут — форма запиту: типи полів, довжини, жодних об'єктів замість рядків.
 */
const { F, R, params } = require("../core");

const ADDRESS = "id_address_type:id recipient_name:txt255 recipient_phone:txt64 country:txt64 region:txt255 city:txt255 street:txt255 building:txt64 apartment:txt64 address_line:txt500 postcode:txt32 carrier_code:txt64 carrier_point_name:txt255 comment:txt1000 is_default:bool";
const FILTERS = "search:str255 kind:str20 id_lifecycle:id? id_legal_type:id? id_manager:id? id_tag:id? country:str64 has_orders:str10 next_event:str20 rfm_segment:str40 cf:arr";

const sortItem = { type: "object", properties: { field: { type: "string", maxLength: 64 }, dir: { type: "string", enum: ["asc", "desc"] } }, additionalProperties: false };
const selection = (spec) => {
	const s = F("all:bool ids:ids " + spec);
	s.properties.filters = F(FILTERS);
	return s;
};
const list = F(FILTERS + " page:uint size:uint");
list.properties.sort = { type: "array", maxItems: 5, items: sortItem };

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	idCp: { params: params("id cp") },
	idSub: { params: params("id sub") },
	idNote: { params: params("id note") },
	idHid: { params: params("id hid") },
	mergePage: { query: F("a:id b:id") },
	card: { params: params("id"), query: F("merged_from:uint merged:uint") },
	list: { body: list },
	timeline: R("id", ""),
	profile: R(
		"id",
		"status:str20 country:txt64 timezone:txt64 id_lang:id? id_legal_type:id? id_lifecycle:id? id_manager:id? note:txt5000 person:obj? organization:obj?"
	),
	tags: R("id", "tags:ids"),
	contactAdd: R("id", "id_contact_type:id value:str500 label:txt20 is_primary:bool marketing_consent:bool"),
	contactUpdate: R("id cp", "value:str500 label:txt20 marketing_consent:bool"),
	addressAdd: R("id", ADDRESS),
	addressUpdate: R("id sub", ADDRESS),
	identifierAdd: R("id", "id_identifier_type:id value:str255 country:txt64 is_verified:bool"),
	accountingRows: R("id", "", [], { rows: { type: "array", maxItems: 100, items: { type: "object", maxProperties: 20 } } }),
	accountingRoles: R("id", "", [], { roles: { type: "array", maxItems: 20, items: { type: "string", maxLength: 32 } } }),
	identifierUpdate: R("id sub", "id_identifier_type:id value:str255 country:txt64 is_verified:bool"),
	relationshipAdd: R("id", "id_other:id rel:str40 title:txt255 note:txt2000 is_primary:bool valid_from:date"),
	relationshipUpdate: R("id sub", "title:txt255 note:txt2000 is_primary:bool valid_from:date valid_to:date"),
	commercial: R("id", "price_group:txt64 discount_percent:num? credit_limit:num? payment_terms_days:uint? default_payment_method:txt64 vat_payer:bool currency:txt3"),
	search: { body: F("q:str255") },
	create: { body: F("kind:str20 name:str255 first_name:str128 last_name:str128 middle_name:str128 email:str254 phone:str64 country:txt64 id_legal_type:id? id_manager:id? force:bool") },
	merge: { body: F("winner:id loser:id", ["winner", "loser"]) },
	autoMerge: { body: F("enabled:bool min_score:uint") },
	notesList: R("id", "before_id:uint? limit:uint"),
	note: R("id", "body:str20000 mentions:ids"),
	noteEdit: R("id note", "body:str20000 mentions:ids"),
	notePin: R("id note", "pinned:bool"),
	bulk: { body: selection("action:str64 value:any") },
	export: { body: selection("") },
	history: R("id", "before_id:uint? limit:uint date_from:date date_to:date entity:str40 id_user:id? source:str40"),
	erase: R("id", "confirm:uint", ["confirm"]),
};
