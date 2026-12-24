"use strict";
/** Схеми маршрутів погоджень (routes/approvals.js); зміст і права перевіряє controllers/approvals/approvals.js. */
const { F } = require("./core");

const decimal = { type: ["string", "number", "null"], maxLength: 40 };
const approver = { type: "object", additionalProperties: false, properties: { user: { type: "integer", minimum: 1 }, group: { type: "integer", minimum: 1 } } };

module.exports = {
	doc: { body: F("doc_type:str48 id:id comment:txt500", ["doc_type", "id"]) },
	decide: { body: F("id:id decision:str8 comment:txt1000", ["id", "decision"], { decision: { type: "string", enum: ["approve", "reject"] } }) },
	list: { body: F("box:txt8 status:txt16 doc_type:txt48 page:uint") },
	byId: { body: F("id:id", ["id"]) },
	route: {
		body: F("id:id? doc_type:str48 doc_kind:txt32 id_organization:id? name:str191 allow_author:bool auto_complete:bool active:bool sort:uint", ["doc_type", "name", "steps"], {
			amount_from: decimal,
			amount_to: decimal,
			steps: {
				type: "array",
				minItems: 1,
				maxItems: 20,
				items: { type: "object", additionalProperties: false, required: ["approvers"], properties: { name: { type: "string", maxLength: 100 }, need: { type: "string", enum: ["any", "all"] }, days: { type: "integer", minimum: 0, maximum: 365 }, approvers: { type: "array", minItems: 1, maxItems: 30, items: approver } } },
			},
		}),
	},
};
