"use strict";
/**
 * Схеми маршрутів контакт-центру (routes/contact-center/contact-center.js): діалоги й налаштування веб-чату.
 */
const { F, R, params } = require("../core");

const WEBCHAT = "site_id:str190 domains:txt5000 brand_color:txt7 lead_timeout_sec:uint? offline_lead_delay_sec:uint? active:bool product_card_enabled:bool offline_lead_enabled:bool config:any";

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	token: { params: { type: "object", properties: { token: { type: "string", minLength: 8, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["token"] } },
	siteParam: { params: { type: "object", properties: { siteId: { type: "string", minLength: 1, maxLength: 190 } }, required: ["siteId"] } },
	list: { body: F("view:str20 tab:str20 limit:uint cursorDate:str40 cursorId:uint?") },
	messages: R("id", "before:uint? limit:uint"),
	send: R("id", "text:str20000"),
	command: R("id", "command:str64 text:txt20000"),
	assign: R("id", "transfer_to:id? release:bool"),
	managers: { body: F("q:str255 page:uint") },
	status: R("id", "status:str20", ["status"]),
	edit: R("id msgId", "text:str20000"),
	sendForm: R("id", "formId:str64", ["formId"]),
	createLead: R("id", "title:txt255 name:txt255 phone:txt64 email:txt254 value:any note:txt5000"),
	createOrder: R("id", "firstname:txt128 lastname:txt128 phone:txt64 email:txt254 note:txt5000", [], { items: { type: "array", maxItems: 200, items: { type: "object", maxProperties: 30 } } }),
	upload: { params: params("id") },
	clientChats: { params: params("id") },
	clientOpen: { params: params("id contact") },
	webchatSave: { body: F(WEBCHAT, ["site_id"]) },
	site: { body: F("site_id:str190", ["site_id"]) },
	siteDelete: { body: F("site_id:str190 confirm:str190", ["site_id"]) },
};
