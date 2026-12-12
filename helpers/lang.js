"use strict";
/**
 * Мова системи (APP_LOCALE) для SQL: назви зі *_lang таблиць для текстів команди, фонових задач і API.
 * sysLangSql(P) — підзапит id мови; код мови перевірено (лише a–z), тож підстановка безпечна.
 */
const iso = () => {
	const v = String(process.env.APP_LOCALE || "uk").toLowerCase();
	return /^[a-z]{2,3}$/.test(v) ? v : "uk";
};
const sysLangSql = (P) => `(SELECT id FROM \`${P}languages\` WHERE iso = '${iso()}' LIMIT 1)`;

module.exports = { iso, sysLangSql };
