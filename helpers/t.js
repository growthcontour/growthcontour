"use strict";
/**
 * Переклад серверних повідомлень поза запитом (канали, валідатори, фонові задачі):
 * мова системи APP_LOCALE. У обробнику запиту краще req.__().
 */
const i18n = require("../config/i18n/i18n");

module.exports = function t(key, vars) {
	return i18n.__({ phrase: key, locale: process.env.APP_LOCALE || "uk" }, vars || {});
};

/**
 * Назви системних записів довідника (code, names: { iso: назва }) — мовою системи APP_LOCALE.
 * Записи, створені іншою мовою, перейменовуються; назви, змінені людиною, лишаються.
 */
module.exports.systemNames = async (db, table, list) => {
	const lang = process.env.APP_LOCALE || "uk";
	for (const x of list) {
		const name = x.names[lang] || x.names.en;
		const other = [...new Set(Object.values(x.names))].filter((n) => n !== name);
		if (other.length) await db.query(`UPDATE ${table} SET name = ? WHERE code = ? AND name IN (?)`, [name, x.code, other]);
	}
};
/** Назва системного запису мовою користувача; змінена людиною — як є */
module.exports.systemName = (list, code, name, lang) => {
	const x = lang && list.find((r) => r.code === code);
	return x && Object.values(x.names).includes(name) ? x.names[lang] || name : name;
};
