"use strict";
/** Схеми маршрутів "Фінанси → Фіскальні чеки" (routes/finance/fiscal.js) */
const { F, s } = require("../core");

const org = { body: F("id_organization:id", ["id_organization"]) };
const period = { body: F("id_organization:id from:date to:date", ["id_organization", "from", "to"]) };
module.exports = {
	org,
	period,
	payment: { body: F("id_order:id", ["id_order", "provider", "id_receipt"], { provider: s.code(32), id_receipt: s.code(64) }) },
	rules: {
		body: F("id_organization:id", ["id_organization", "rows"], {
			rows: { type: "array", maxItems: 500, items: { type: "object", properties: { id: s.id, mode: { enum: require("../../controllers/finance/fiscal").MODES } }, required: ["id", "mode"] } },
		}),
	},
};
