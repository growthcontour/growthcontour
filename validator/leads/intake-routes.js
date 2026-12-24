"use strict";
/**
 * Схеми маршрутів форм прийому лідів і вебхуків лідів (routes/leads/intake.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/leads/settings/intake/list/
	settingsIntakeList: { body: F("") },
	// POST /api/leads/settings/intake/get/
	settingsIntakeGet: { body: F("id:id", ["id"]) },
	// POST /api/leads/settings/intake/generate/
	settingsIntakeGenerate: { body: F("name:str255 note:txt5000 expires_at:date id_manager:id? id_pipeline:id? id_priority:id? id_source:id? id_stage:id? id_status:id? tags:arr allowed_domains:any allowed_ips:any dedupe_hours:uint? rate_limit:uint? honeypot:txt64 notify_manager:bool source_check_mode:txt20 success_redirect:txt1000 field_map:txt10000") },
	// POST /api/leads/settings/intake/update/
	settingsIntakeUpdate: { body: F("name:str255 note:txt5000 expires_at:date id_manager:id? id_pipeline:id? id_priority:id? id_source:id? id_stage:id? id_status:id? tags:arr allowed_domains:any allowed_ips:any dedupe_hours:uint? rate_limit:uint? honeypot:txt64 notify_manager:bool source_check_mode:txt20 success_redirect:txt1000 field_map:txt10000 id:id is_active:bool", ["id"]) },
	// POST /api/leads/settings/intake/revoke/
	settingsIntakeRevoke: { body: F("id:id reason:txt1000", ["id"]) },
	// POST /api/leads/settings/intake/delete/
	settingsIntakeDelete: { body: F("id:id", ["id"]) },
	// POST /api/leads/settings/intake/log/
	settingsIntakeLog: { body: F("id:id result:txt20 page:uint size:uint", ["id"]) },
	// POST /api/leads/settings/webhooks/list/
	settingsWebhooksList: { body: F("") },
	// POST /api/leads/settings/webhooks/get/
	settingsWebhooksGet: { body: F("id:id", ["id"]) },
	// POST /api/leads/settings/webhooks/save/
	settingsWebhooksSave: { body: F("id:id? name:str255 url:str1000 method:txt10 secret:txt255 headers:txt10000 events:strs is_active:bool note:txt5000") },
	// POST /api/leads/settings/webhooks/delete/
	settingsWebhooksDelete: { body: F("id:id", ["id"]) },
	// POST /api/leads/settings/webhooks/test/
	settingsWebhooksTest: { body: F("id:id", ["id"]) },
	// POST /api/leads/settings/webhooks/retry/
	settingsWebhooksRetry: { body: F("id:id", ["id"]) },
	// POST /api/leads/settings/webhooks/log/
	settingsWebhooksLog: { body: F("id:id result:txt20 page:uint size:uint", ["id"]) },
};
