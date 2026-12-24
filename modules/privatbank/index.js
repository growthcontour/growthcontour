"use strict";

/**
 * Модуль "ПриватБанк" — банк для Фінанси → Банківські виписки → "Підключення" (controllers/finance/bank-api.js).
 *  - виписки й залишки рахунків ФОП і компаній через API "Автоклієнт";
 *  - платежі з платіжних інструкцій створюються в Приват24 для бізнесу, де їх підписує людина.
 * Власних сторінок, таблиць і задач модуль не має: ключі, розклад і рядки виписок веде ядро.
 */
const BaseModule = require("../../core/modules/modules");
const bankApi = require("../../controllers/finance/bank-api");
const api = require("./controllers/api");
const provider = require("./controllers/provider");

class PrivatbankModule extends BaseModule {
	async enable() {
		api.setTimeoutMs(((this.config && this.config.config) || {}).timeout_ms);
		bankApi.registerProvider("privatbank", provider);
		return super.enable();
	}

	async disable() {
		bankApi.unregisterProvider("privatbank");
		return super.disable();
	}
}

module.exports = PrivatbankModule;
