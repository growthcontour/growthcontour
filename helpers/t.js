"use strict";
/**
 * Переклад серверних повідомлень поза запитом (канали, валідатори, фонові задачі):
 * мова системи APP_LOCALE. У обробнику запиту краще req.__().
 */
const i18n = require("../config/i18n/i18n");

module.exports = function t(key, vars) {
	return i18n.__({ phrase: key, locale: process.env.APP_LOCALE || "uk" }, vars || {});
};
