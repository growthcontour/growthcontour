"use strict";

/**
 * Модуль "Вчасно" — сервіс для Фінанси → Електронні документи (controllers/documents/edo.js).
 * Вчасно.ЕДО (API v2, потрібен тариф "Інтеграція") і підпис хмарним ключем Вчасно.КЕП.
 * Власних сторінок, таблиць і задач модуль не має.
 */
const BaseModule = require("../../core/modules/modules");
const edo = require("../../controllers/documents/edo");
const api = require("./controllers/api");
const provider = require("./controllers/provider");

class VchasnoModule extends BaseModule {
	async enable() {
		api.setTimeoutMs(((this.config && this.config.config) || {}).timeout_ms);
		edo.registerProvider("vchasno", provider);
		return super.enable();
	}

	async disable() {
		edo.unregisterProvider("vchasno");
		return super.disable();
	}
}

module.exports = VchasnoModule;
