"use strict";
/**
 * Схеми маршрутів чату (routes/chat/chat.js) для validator/core.js.
 * Вміст повідомлень, налаштувань, нагадувань і завдань глибше перевіряють схеми з validator/chat/chat.js,
 * тут — форма запиту: типи, межі, жодних об'єктів замість рядків чи рядків замість масивів.
 */
const { s } = require("../core");

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const optId = { anyOf: [s.idOrZero, { type: "null" }] };
const flag = { type: ["boolean", "integer", "string", "null"], maxLength: 5 };
const roomCode = { type: "string", maxLength: 64, pattern: "^[A-Za-z0-9_-]*$" };
const iso = { type: "string", maxLength: 40 };
const data = { type: "object" }; // поля перевіряє відповідна схема validator/chat/chat.js

const P = {
	id: { params: { type: "object", properties: { id: s.id }, required: ["id"] } },
	idUid: { params: { type: "object", properties: { id: s.id, uid: s.id }, required: ["id", "uid"] } },
	code: { params: { type: "object", properties: { code: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["code"] } },
};
const withId = (body) => ({ ...P.id, body });

module.exports = {
	empty: { body: obj({}) },
	page: { query: { type: "object", properties: { room: roomCode } } },
	analyticsPage: { query: { type: "object", properties: { from: { anyOf: [s.date, { type: "string", maxLength: 0 }] }, to: { anyOf: [s.date, { type: "string", maxLength: 0 }] } } } },
	analytics: { body: obj({ from: { anyOf: [s.date, { type: "string", maxLength: 0 }] }, to: { anyOf: [s.date, { type: "string", maxLength: 0 }] } }) },
	q: { body: obj({ q: { type: "string", maxLength: 255 } }) },
	direct: { body: obj({ id_user: s.id }, ["id_user"]) },
	create: { body: obj({ data }, ["data"]) },
	resolve: { body: obj({ code: roomCode }, ["code"]) },
	idOnly: P.id,
	idUid: P.idUid,
	fileCode: { ...P.code, query: { type: "object", properties: { download: { type: "string", enum: ["0", "1"] } } } },
	idData: withId(obj({ data }, ["data"])),
	members: withId(obj({ users: s.ids(1000) }, ["users"])),
	role: { ...P.idUid, body: obj({ role: { type: "string", maxLength: 20, pattern: "^[a-z_]+$" } }, ["role"]) },
	idValue: withId(obj({ value: flag })),
	history: withId(obj({ before: optId, after: optId, around: optId, limit: { type: "integer", minimum: 1, maximum: 200 } })),
	send: withId(obj({ data }, ["data"])),
	read: withId(obj({ id_message: s.id }, ["id_message"])),
	draft: withId(obj({ text: { type: ["string", "null"], maxLength: 20000 } })),
	edit: withId(obj({ body: { type: "string", maxLength: 20000 } }, ["body"])),
	forward: withId(obj({ rooms: s.ids(20), comment: { type: ["string", "null"], maxLength: 20000 } }, ["rooms"])),
	after: withId(obj({ after: s.idOrZero })),
	react: withId(obj({ emoji: { type: "string", minLength: 1, maxLength: 32 } }, ["emoji"])),
	reminder: withId({ type: "object" }),
	task: withId({ type: "object" }),
	vote: withId(obj({ options: s.ids(50) }, ["options"])),
	check: withId(obj({ id_item: s.id, done: flag }, ["id_item"])),
	decision: withId(obj({ value: flag, note: { type: ["string", "null"], maxLength: 2000 } })),
	share: { body: obj({ comment: { type: ["string", "null"], maxLength: 20000 }, records: { type: "array", maxItems: 20 }, rooms: s.ids(20), users: s.ids(20) }) },
	subscription: withId({ type: "object" }),
	thread: withId(obj({ before: optId })),
	reschedule: withId(obj({ send_at: iso }, ["send_at"])),
	search: { body: { type: "object" } },
	upload: withId({ type: "object", properties: { as_file: { type: "string", enum: ["0", "1"] } } }),
	files: withId(obj({ kind: { type: "string", maxLength: 20, pattern: "^[a-z_]*$" }, before: optId })),
	status: { body: obj({ data }, ["data"]) },
};
