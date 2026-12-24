"use strict";
/**
 * Схеми маршрутів соцмереж контакт-центру (routes/contact-center/social/social.js).
 * Склад публікації (тексти, варіанти, медіа, цілі) глибше перевіряє controllers/contact-center/social/posts.js.
 */
const { F, R, params } = require("../core");

const sortItem = { type: "object", properties: { field: { type: "string", maxLength: 64 }, dir: { type: "string", enum: ["asc", "desc"] } }, additionalProperties: false };
const withSort = (schema) => {
	schema.properties.sort = { type: "array", maxItems: 5, items: sortItem };
	return schema;
};

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	statsPage: { query: F("at:str40") },
	postsList: { body: withSort(F("q:str255 status:str20 id_account:uint? from:date to:date page:uint size:uint")) },
	calendar: { body: F("start:dt end:dt status:str20 id_account:uint?") },
	reschedule: R("id", "publish_at:dt", ["publish_at"]),
	postSave: { body: F("id:id? action:str20 publish_at:dt title:txt255 text:txt70000 first_comment:txt5000 targets:arr media:arr variants:obj?") },
	retry: R("id", "id_target:id?"),
	reject: R("id", "note:txt2000"),
	snippetsList: { body: F("q:str255 kind:str20") },
	snippetSave: { body: F("id:id? name:str255 kind:str20 network:txt40 content:str20000") },
	account: { body: F("id_account:uint?") },
	statsList: { body: withSort(F("days:uint id_account:uint? page:uint size:uint")) },
	statsSummary: { body: F("days:uint id_account:uint?") },
	accountSave: { body: F("id:id? name:str255 network:str40 id_channel:id? target:txt500 token:txt4000 status:txt20") },
	mediaList: { body: F("kind:str20 page:uint size:uint") },
};
