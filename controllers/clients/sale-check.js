"use strict";

/**
 * Перевірка контрагента під час продажу: податковий статус на дату і ризикові ознаки (дані — controllers/clients/accounting.js).
 *   no_status — в організації не вказано податковий статус; ended — усі статуси закінчились, чинного на дату немає;
 *   stale     — статус не перевіряли довше, ніж задано днів; risk — діюча ознака рівня "увага" або "небезпека".
 * Рівень danger (небезпека, закінчений статус, помилка пакета країни) у режимі "не дозволяти" зупиняє створення замовлення,
 * warning лише попереджає. Пакет країни додає свої перевірки: registerCheck(country, async ({ client, status, id_organization, date }) =>
 * [{ level, names: { en, uk, … } }]). Приватним особам без податкового статусу перевіряються тільки ознаки.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const logging = require("../../logging/logging");
const acc = require("./accounting");

const LEVELS = ["warning", "danger"];
const CHECKS = new Map();
function registerCheck(country, fn) {
	const c = String(country || "").toUpperCase();
	if (!/^[A-Z]{2}$/.test(c) || typeof fn !== "function") throw new Error("sale-check.registerCheck: country, fn");
	CHECKS.set(c, fn);
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

/** Висновок за статусами: [{ code, level, date, days }] */
function statusIssues({ kind, statuses, date, staleDays }) {
	const now = statuses.find((s) => (!s.date_from || s.date_from <= date) && (!s.date_to || s.date_to >= date));
	if (!statuses.length) return kind === "organization" ? [{ code: "no_status", level: "warning" }] : [];
	if (!now) {
		const last = statuses.map((s) => s.date_to).filter((d) => d && d < date).sort().pop();
		return [last ? { code: "ended", level: "danger", date: last } : { code: "no_status", level: "warning" }];
	}
	if (!staleDays) return [];
	if (!now.date_checked) return [{ code: "never_checked", level: "warning" }];
	const days = daysBetween(now.date_checked, date);
	return days > staleDays ? [{ code: "stale", level: "warning", date: now.date_checked, days }] : [];
}

/** { id_client, name, level, issues: [{ code, level, text(lang) … }] } або null — зауважень немає */
async function check({ id_client, id_organization, date, staleDays = 90 }) {
	const id = Number(id_client);
	if (!id) return null;
	const [[c]] = await pool.query(`SELECT id, kind, country, display_name FROM \`${P}clients\` WHERE id = ?`, [id]);
	if (!c) return null;
	const day = date || require("../finance/settlements").today();
	const statuses = await acc.statuses(id);
	const issues = statusIssues({ kind: c.kind, statuses, date: day, staleDays });
	for (const f of await acc.activeFlags([id], LEVELS)) issues.push({ code: "risk", level: f.level, flag: f.code });
	const status = await acc.statusAt(id, day);
	const country = String((status && status.tax_country) || c.country || "").toUpperCase();
	if (CHECKS.has(country))
		try {
			for (const x of (await CHECKS.get(country)({ client: { id, kind: c.kind, country, name: c.display_name }, status, id_organization: Number(id_organization) || null, date: day })) || []) issues.push({ code: "pack", level: x.level === "danger" ? "danger" : "warning", names: x.names });
		} catch (e) {
			logging.error("[sale check]", e);
		}
	return issues.length ? { id_client: id, name: c.display_name, level: issues.some((x) => x.level === "danger") ? "danger" : "warning", issues } : null;
}

/** Тексти зауважень мовою користувача */
function texts(req, r) {
	const lang = (typeof req.getLocale === "function" && req.getLocale()) || "en";
	const packs = new Map(acc.packRisks(lang).map((x) => [x.code, x.name]));
	return r.issues.map((x) => {
		if (x.code === "pack") return x.names[lang] || x.names.en;
		if (x.code === "risk") return packs.get(x.flag) || req.__(`clients.tax.risk.${x.flag}`);
		return req.__(`settlements.tax.${x.code}`, { date: x.date || "", days: x.days || "" });
	});
}

/** Перед створенням замовлення: null, { mode, text } або 409, якщо режим "не дозволяти" і є небезпека */
async function checkOrder(req, { id_client, id_organization }) {
	const s = await require("../finance/settlements").getSettings();
	if (s.tax_check === "off" || !Number(id_client)) return null;
	const r = await check({ id_client, id_organization, staleDays: s.tax_check_days });
	if (!r) return null;
	const list = texts(req, r).join("; ");
	if (s.tax_check === "block" && r.level === "danger") throw Object.assign(new Error("settlements.e.tax_blocked"), { status: 409, vars: { name: r.name, list } });
	return { mode: s.tax_check, name: r.name, text: list };
}
/** Для картки замовлення й угоди: { id_client, level, texts } або null */
async function infoFor(req, { id_client, id_organization }) {
	const s = await require("../finance/settlements").getSettings();
	if (s.tax_check === "off" || !Number(id_client)) return null;
	const r = await check({ id_client, id_organization, staleDays: s.tax_check_days });
	return r ? { id_client: r.id_client, level: r.level, texts: texts(req, r) } : null;
}

module.exports = { registerCheck, check, checkOrder, infoFor, _test: { statusIssues } };
