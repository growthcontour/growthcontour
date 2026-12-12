"use strict";
/**
 * Схеми маршрутів підтримки (routes/support/support.js). Допустимі статуси, пріоритети й зв'язки перевіряє контролер.
 */
const { F, R, params } = require("../core");

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	list: { body: F("status:txt20 priority:txt20 q:txt100 mine:bool overdue:bool page:uint? size:uint?") },
	create: { body: F("subject:str255 description:txt20000 priority:txt20 id_client:id? id_order:id? id_conversation:id? id_user:id? source:txt20", ["subject"]) },
	update: R("id", "status:txt20 priority:txt20 id_user:id? subject:txt255"),
	comment: R("id", "text:str20000 is_internal:bool", ["text"]),
	users: { body: F("q:txt60") },
};
