"use strict";
/**
 * Схеми маршрутів каналів контакт-центру і push-підписок (routes/contact-center/channels/channels.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /contact-center/channels/:id/
	centerChannelsIdPage: { params: params("id") },
	// POST /api/contact-center/channels/list/
	centerChannelsList: { body: F("") },
	// POST /api/contact-center/channels/create/
	centerChannelsCreate: { body: F("name:str255 type:str40", ["type"]) },
	// POST /api/contact-center/channels/:id/update/
	// Поля типів каналу (вебчат — allowed_origins; Telegram/Facebook/Instagram — token, app_id, …) глибоко перевіряє type.validate()
	channelsIdUpdate: { params: params("id"), body: F("name:str255 status:any notify:any recipients:any widget_config:any allowed_origins:any token:any app_id:any app_secret:any app_secret_clear:any page_id:any") },
	// POST /api/contact-center/channels/:id/refresh/
	channelsIdRefresh: { params: params("id") },
	// POST /api/contact-center/channels/:id/status/
	channelsIdStatus: { params: params("id"), body: F("status:any") },
	// POST /api/contact-center/channels/:id/delete/
	channelsIdDelete: { params: params("id") },
	// POST /api/contact-center/channels/:id/notify/test-telegram/
	notifyTestTelegram: { params: params("id") },
	// POST /api/contact-center/push/vapid-key/
	pushVapidKey: { body: F("") },
	// POST /api/contact-center/push/subscribe/
	centerPushSubscribe: { body: F("subscription:obj", ["subscription"]) },
	// POST /api/contact-center/push/unsubscribe/
	centerPushUnsubscribe: { body: F("endpoint:str2000") },
};
