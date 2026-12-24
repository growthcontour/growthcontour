"use strict";
/**
 * Схеми маршрутів замовлень (routes/orders/orders.js) для validator/core.js.
 * Зовнішні точки прийому (receive, receive/quick, statuses/pull, clients/receive) мають власні схеми
 * в validator/orders/receive*.js; тут для них — лише форма запиту.
 * Склад замовлення, доставку й оплату глибше перевіряють контролери; тут — типи й межі.
 */
const { F, R, params } = require("../core");

const sortItem = { type: "object", properties: { field: { type: "string", maxLength: 64 }, dir: { type: "string", enum: ["asc", "desc"] } }, additionalProperties: false };
const LIST = F(
	"search:str255 status:uint? financial_status:txt40 fulfillment_status:txt40 source_channel:txt40 id_integration:uint? mine:bool currency:uint? date_from:date date_to:date page:uint size:uint ext:obj? cf:arr"
);
LIST.properties.sort = { type: "array", maxItems: 5, items: sortItem };

const items = { type: "array", maxItems: 500, items: { type: "object", maxProperties: 50 } };

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	idOrder: { params: params("id_order") },
	search: { body: F("q:str255") },
	promo: { body: F("code:str64 currency:uint? id_client:id? id_integration:id?", [], { items }) },
	create: { body: F("id_client:id? id_integration:id? id_organization:id? currency:uint? client:obj? delivery:obj? payment:obj? discount:any bonus:any promo:any note:txt5000", [], { items }) },
	byId: { body: F("id:id", ["id"]) },
	statusSave: { body: F("id:id? names:obj color_text:txt20 color_background:txt20 icon:txt64 id_template:id? count_in_revenue:bool delivery:bool hidden:bool invoice:bool is_final:bool is_negative:bool logable:bool paid:bool pdf_delivery:bool pdf_invoice:bool send_email:bool shipped:bool") },
	list: { body: LIST },
	bulk: { body: F("action:str64 ids:ids id_status:id? id_manager:id? comment:txt5000") },
	merge: { body: F("ids:ids", ["ids"]) },
	templateSave: { body: F("id:id? name:str255 text:str20000 status:txt20 id_service:id? trigger_event:txt64 trigger_statuses:ids integrations:ids") },
	messagePreview: R("id", "text:str20000"),
	messageSend: R("id", "id_service:id? id_template:id? text:str20000"),
	clientLink: R("id", "id_client:id", ["id_client"]),
	take: R("id", "force:bool"),
	organization: R("id", "id_organization:id", ["id_organization"]),
	status: R("id", "id_status:id comment:txt5000 notify:bool", ["id_status"]),
	// Зовнішні точки: обмеження форми, поля — у власних схемах
	external: { body: { type: "object", maxProperties: 200 } },
};
