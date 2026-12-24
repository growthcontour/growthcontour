"use strict";
/**
 * Схеми публічних маршрутів розсилки: пікселі, підтвердження, перегляд, підписка (routes/mailing/public.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /mailing/open/:file
	mailingOpenFilePage: { params: { type: "object", properties: { file: { type: "string", minLength: 21, maxLength: 100, pattern: "^[A-Za-z0-9_.-]+$" } }, required: ["file"] } },
	// GET /mailing/confirm/:token
	mailingConfirmTokenPage: { params: { type: "object", properties: { token: { type: "string", minLength: 21, maxLength: 90, pattern: "^[A-Za-z0-9_.-]+$" } }, required: ["token"] } },
	// POST /api/mailing/confirm/:token
	mailingConfirmToken: { params: { type: "object", properties: { token: { type: "string", minLength: 21, maxLength: 90, pattern: "^[A-Za-z0-9_.-]+$" } }, required: ["token"] }, body: F("action:txt20 lists:arr") },
	// GET /mailing/view/:token
	mailingViewTokenPage: { params: { type: "object", properties: { token: { type: "string", minLength: 21, maxLength: 90, pattern: "^[A-Za-z0-9_.-]+$" } }, required: ["token"] } },
	// POST /api/mailing/subscribe
	mailingSubscribe: { body: F("email:str254 first_name:txt128 last_name:txt128 lang:txt10 list:any lists:any consent:bool return_url:txt2000 website:txt255") },
};
