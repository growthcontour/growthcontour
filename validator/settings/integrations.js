"use strict";
/**
 * Схеми маршрутів інтеграцій із сайтами (routes/settings/integrations/integrations.js).
 * Поля, що залежать від платформи (обов'язковість адреси, ключа, статусу), перевіряє readBody у маршруті.
 */
const { F } = require("../core");

const INTEGRATION =
	"id:id? platform:str64 platform_version:txt32 name:str255 order_prefix:txt16 base_url:txt255 callback_url:txt1000 outbound_token:txt255 default_status_id:id? id_organization:id? alert_emails:any assortment_mode:txt20 content_rule:any price_rule:any stock_rule:any status:any color_text:txt20 color_background:txt20 sync_orders_out:bool sync_status_out:bool note:txt5000 required_fields:any notify:obj? quota_day:uint";

module.exports = {
	empty: { body: F("") },
	byId: { body: F("id:id", ["id"]) },
	save: { body: F(INTEGRATION) },
	notifyTest: { body: F("id:id? notify:obj?") },
	assortmentGet: { body: F("entity:str40 id:id", ["entity", "id"]) },
	categoriesSave: { body: F("id:id mode:txt20 root:any default:any unmapped:any map:any rules:any", ["id"]) },
	errors: { body: F("id_integration:id", ["id_integration"]) },
	retry: { body: F("id_integration:id ids:ids", ["id_integration"]) },
	overrides: { body: F("id:id id_integration:id overrides:any", ["id", "id_integration"]) },
	set: { body: F("entity:str40 id:id? ids:ids id_integration:id mode:txt20", ["entity", "id_integration"]) },
};
