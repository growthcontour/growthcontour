"use strict";

/**
 * Автоматизації обліку: спільне для сутностей цієї теки (гроші, борги, залишки, податки, документи).
 * Підписи подій і полів — спільні ключі automations.ev.acc.* і automations.f.acc.*, стани — з локалей самих розділів.
 */
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const { D } = require("../../../helpers/money");

const P = config.get("configDatabase").prefix;
const HOUR = 3600000;

/** Подія і поле зі спільним підписом */
const ev = (key, extra = {}) => ({ key, label: `automations.ev.acc.${key}`, ...extra });
const field = (key, type, extra = {}) => ({ key, type, label_key: `automations.f.acc.${key}`, ...extra });
const days = (key = "days", min = 0, label) => ({ key, type: "number", min, max: 365, required: true, label_key: `automations.p.${label || key}` });
const sel = (key, source, required = true) => ({ key, type: "select", source, required });

const today = () => require("../../finance/settlements").today();
const ymd = (v) => (!v ? null : v instanceof Date ? new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString().slice(0, 10) : String(v).slice(0, 10));
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
/** Днів від a до b: додатне — b пізніше */
const between = (a, b) => (a && b ? Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000) : null);
const appUrl = (u) => (process.env.APP_URL || "").replace(/\/$/, "") + u;
const dayParam = (rule, key = "days") => Math.max(0, parseInt((rule.compiled.params || {})[key], 10) || 0);

/** Сума в основній валюті на дату; курсу немає — null (умова за сумою не справдиться) */
async function base(amount, currency, date) {
	if (amount === null || amount === undefined) return null;
	const cur = await require("../../orders/currency").getBase();
	if (!currency || currency === cur) return Number(D(amount).toFixed(2));
	try {
		return Number((await require("../../finance/rates").convert(amount, currency, cur, date || today())).amount.toString());
	} catch (e) {
		if (!e.status) throw e;
		return null;
	}
}

/** Перекладач мовою користувача: назви станів і видів для списків редактора */
async function translator(idLang) {
	const [[l]] = await pool.query(`SELECT iso FROM \`${P}languages\` WHERE id = ?`, [idLang]).catch(() => [[null]]);
	const locale = (l && l.iso) || process.env.APP_LOCALE || "uk";
	const i18n = require("../../../config/i18n/i18n");
	return (phrase) => i18n.__({ phrase, locale });
}
/** Список варіантів з ключів локалі: [{ id, name }] */
const list = (t, prefix, keys) => keys.map((k) => ({ id: k, name: t(`${prefix}.${k}`) }));

async function organizations() {
	const [rows] = await pool.query(`SELECT id, name_short AS name FROM \`${P}organizations\` ORDER BY name_short`);
	return rows;
}
async function orgName(id) {
	if (!id) return "";
	const [[o]] = await pool.query(`SELECT name_short FROM \`${P}organizations\` WHERE id = ?`, [id]);
	return o ? o.name_short : "";
}
/** Назва контрагента запису з полями id_client, id_supplier, counterparty */
async function partyName(r) {
	if (r.id_client) return ((await pool.query(`SELECT display_name AS name FROM \`${P}clients\` WHERE id = ?`, [r.id_client]))[0][0] || {}).name || "";
	if (r.id_supplier) return ((await pool.query(`SELECT name FROM \`${P}products_suppliers\` WHERE id = ?`, [r.id_supplier]))[0][0] || {}).name || "";
	return r.counterparty || "";
}
const latest = async (table, where = "1 = 1") => ((await pool.query(`SELECT MAX(id) AS id FROM ${table} WHERE ${where}`))[0][0] || {}).id;

/**
 * Запит від імені працівника: документ створюється з його правами й доступом до організацій, а не з правами системи.
 * page і action — право, без якого дія завершується помилкою.
 */
async function asUser(idUser, page, action) {
	const auth = require("../../authorization/authorization");
	const [[u]] = await pool.query(`SELECT id, id_lang FROM \`${P}users\` WHERE id = ? AND active = 1`, [Number(idUser) || 0]);
	if (!u) throw new Error(await text("automations.x.user"));
	const user = { userId: Number(u.id), id: Number(u.id), permissions: await auth.permissionsFor(u.id), ...(await auth.scopeFor(u.id)), id_lang: u.id_lang || 1 };
	const i18n = require("../../../config/i18n/i18n");
	const req = { user, __: (phrase, vars) => i18n.__({ phrase, locale: process.env.APP_LOCALE || "uk" }, vars || {}) };
	if (page && !auth.hasPermission(req, page, action)) throw new Error(await text("automations.x.rights"));
	return req;
}
async function text(phrase, vars) {
	return require("../../../config/i18n/i18n").__({ phrase, locale: process.env.APP_LOCALE || "uk" }, vars || {});
}
/** Помилка контролера з ключем локалі → зрозумілий текст у журналі автоматизації */
async function call(fn) {
	try {
		return await fn();
	} catch (e) {
		if (!e.status) throw e;
		throw new Error(await text(e.message, e.vars || e.params));
	}
}

/** Дні до строку: менші за нуль — прострочено */
const left = (due) => between(today(), ymd(due));

module.exports = { pool, P, D, HOUR, ev, field, days, sel, today, ymd, addDays, between, left, appUrl, dayParam, base, translator, list, organizations, orgName, partyName, latest, asUser, call, text };
