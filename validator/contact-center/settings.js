"use strict";
/**
 * Схеми маршрутів налаштувань контакт-центру й шаблонів відповідей (routes/contact-center/settings.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/contact-center/settings/save/
	centerSettingsSave: { body: loose },
	// POST /api/contact-center/settings/stats/
	centerSettingsStats: { body: F("days:uint") },
	// POST /api/contact-center/settings/replies/
	centerSettingsReplies: { body: F("") },
	// POST /api/contact-center/replies/
	contactCenterReplies: { body: F("") },
	// POST /api/contact-center/replies/save/
	centerRepliesSave: { body: F("id:id? title:str255 text:str20000 shortcut:txt64 scope:txt20 id_channel:uint? tags:any") },
	// POST /api/contact-center/replies/delete/
	centerRepliesDelete: { body: F("id:id", ["id"]) },
	// POST /api/contact-center/replies/used/
	centerRepliesUsed: { body: F("id:id", ["id"]) },
	// POST /api/contact-center/chat/:id/desk/
	chatIdDesk: { params: params("id") },
};
