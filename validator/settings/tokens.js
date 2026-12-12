"use strict";
/**
 * Схеми маршрутів токенів прийому замовлень (routes/settings/tokens/tokens.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/settings/tokens/list/
	settingsTokensList: { body: F("") },
	// POST /api/settings/tokens/get/
	settingsTokensGet: { body: F("id:id", ["id"]) },
	// POST /api/settings/tokens/generate/
	settingsTokensGenerate: { body: F("name:str255 note:txt5000 expires_at:date id_integration:id? allowed_domains:any allowed_ips:any source_check_mode:txt20 environment:txt10 can_create_orders:bool can_create_clients:bool") },
	// POST /api/settings/tokens/update/
	settingsTokensUpdate: { body: F("name:str255 note:txt5000 expires_at:date id_integration:id? allowed_domains:any allowed_ips:any source_check_mode:txt20 id:id status:any", ["id"]) },
	// POST /api/settings/tokens/revoke/
	settingsTokensRevoke: { body: F("id:id reason:txt1000", ["id"]) },
	// POST /api/settings/tokens/delete/
	settingsTokensDelete: { body: F("id:id", ["id"]) },
	// POST /api/settings/tokens/log/
	settingsTokensLog: { body: F("id:id result:txt20 page:uint size:uint", ["id"]) },
};
