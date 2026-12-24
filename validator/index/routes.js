"use strict";
/**
 * Схеми маршрутів головної (routes/index/index.js): календар, "Мій день", задачі, фонові завдання.
 * Поля подій, перенесення, відповідей і налаштувань календаря глибше перевіряє validator/index/calendar.js.
 */
const { F, R, params } = require("../core");

const loose = { type: "object", maxProperties: 100 };

module.exports = {
	empty: { body: F("") },
	event: { params: params("eventId") },
	job: { params: params("id") },
	range: { body: loose },
	list: { body: F("from:dt limit:uint") },
	eventSave: { body: loose },
	eventEdit: { params: params("eventId"), body: loose },
	q: { body: F("q:str255") },
	myDay: { body: F("days_back:uint") },
	links: { body: F("type:str40 id:id scope:txt40 limit:uint", ["type", "id"]) },
	status: R("eventId", "status:str20", ["status"]),
	respond: { params: params("eventId"), body: loose },
	hide: R("eventId", "hidden:bool"),
	settings: { body: loose },
	tasks: { body: F("q:str255 scope:str20 status:str20 id_user:id? page:uint size:uint limit:uint offset:uint") },
};
