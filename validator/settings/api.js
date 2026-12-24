"use strict";
/**
 * Схеми для routes/settings/api/api.js — API-ключі та вихідні вебхуки.
 * Бізнес-перевірки (існування користувача, відомі scopes/події, безпечна адреса вебхука) лишаються в контролерах.
 */
const { s } = require("../core");

const idBody = { type: "object", properties: { id: s.id }, required: ["id"], additionalProperties: false };
const emptyBody = { type: "object", properties: {}, additionalProperties: false };

const keyFields = {
	name: s.str(128),
	scopes: { type: "array", maxItems: 100, items: s.code(64) },
	allowed_ips: {
		anyOf: [
			{ type: "string", maxLength: 2500 },
			{ type: "array", maxItems: 50, items: { type: "string", maxLength: 45 } },
		],
	},
	rate_per_min: { type: "integer", minimum: 0, maximum: 100000 },
	quota_day: { type: "integer", minimum: 0, maximum: 4294967295 },
	expires_at: { anyOf: [{ type: "string", maxLength: 0 }, s.date, { type: "null" }] },
	id_user: s.idOrZero,
};

module.exports = {
	list: { body: emptyBody },
	byId: { body: idBody },
	keyCreate: { body: { type: "object", properties: keyFields, required: [], additionalProperties: false } },
	keyUpdate: {
		body: {
			type: "object",
			properties: { ...keyFields, id: s.id, status: { type: "string", enum: ["active", "disabled"] } },
			required: ["id"],
			additionalProperties: false,
		},
	},
	hookSave: {
		body: {
			type: "object",
			properties: {
				id: s.idOrZero,
				name: s.str(128),
				url: { type: "string", maxLength: 1000 },
				events: { type: "array", maxItems: 200, items: { type: "string", maxLength: 100, pattern: "^[A-Za-z0-9_.*-]+$" } },
				status: { type: "string", enum: ["active", "disabled"] },
				secret: { type: "string", maxLength: 200 },
				quota_day: { type: "integer", minimum: 0, maximum: 4294967295 },
			},
			required: [],
			additionalProperties: false,
		},
	},
};
