"use strict";

/**
 * Погодження документів — чиста логіка без бази (controllers/approvals/approvals.js):
 *   вибір маршруту за типом, видом, організацією і сумою; хто має погодити крок; коли крок і маршрут завершено.
 *
 * Крок маршруту: { name, need: "any" | "all", days, approvers: [{ user: 5 }, { group: 2 }] }.
 *   any — досить одного погоджувача; all — має погодити кожен рядок списку (група — будь-який її учасник).
 */
const money = require("../../helpers/money");

const NEEDS = ["any", "all"];
const keyOf = (a) => (a.user ? `u${Number(a.user)}` : `g${Number(a.group)}`);

/**
 * Маршрут для документа: активний, того ж типу (і виду, якщо вказано), своєї організації або спільний, сума в межах.
 * Точніший має перевагу: організація → вид документа → більша нижня межа суми → порядок.
 * Сума в основній валюті невідома (немає цін чи курсу) — межі суми не відсіюють: інакше порожня ціна обходила б погодження.
 */
function pickRoute(routes, doc) {
	const amount = doc.amount_base == null || doc.amount_base === "" ? null : money.D(doc.amount_base).abs();
	const fit = routes.filter((r) => {
		if (!r.active || r.doc_type !== doc.doc_type) return false;
		if (r.doc_kind && r.doc_kind !== doc.kind) return false;
		if (r.id_organization && Number(r.id_organization) !== Number(doc.id_organization)) return false;
		if (!r.steps || !r.steps.length) return false;
		if (amount === null) return true;
		if (r.amount_from != null && amount.lt(r.amount_from)) return false;
		if (r.amount_to != null && !amount.lt(r.amount_to)) return false;
		return true;
	});
	const from = (r) => money.D(r.amount_from == null ? 0 : r.amount_from);
	fit.sort((a, b) => !!b.id_organization - !!a.id_organization || !!b.doc_kind - !!a.doc_kind || from(b).minus(from(a)).sign() || Number(a.sort || 0) - Number(b.sort || 0) || Number(a.id) - Number(b.id));
	return fit[0] || null;
}

/** Рядки кроку, за якими ще немає погодження (для any — усі, доки не погодив хоч один) */
function openKeys(step, decisions) {
	const done = new Set(decisions.filter((d) => d.decision === "approve").map((d) => d.approver_key));
	if (step.need === "any") return done.size ? [] : step.approvers.map(keyOf);
	return step.approvers.map(keyOf).filter((k) => !done.has(k));
}

/**
 * За яким рядком користувач може прийняти рішення (null — не може).
 * Особистий рядок має перевагу над груповим. Одна людина не закриває два рядки кроку "всі" (принцип двох осіб):
 * якщо вона вже погодила цей крок, другий рядок має погодити інша. Автор документа — лише якщо маршрут дозволяє.
 */
function keyFor(step, decisions, user, author, allowAuthor) {
	if (!step) return null;
	if (author && Number(author) === Number(user.id) && !allowAuthor) return null;
	if (decisions.some((d) => Number(d.id_user) === Number(user.id))) return null;
	const open = openKeys(step, decisions);
	const own = `u${Number(user.id)}`;
	if (open.includes(own)) return own;
	return (user.groups || []).map((g) => `g${Number(g)}`).find((k) => open.includes(k)) || null;
}

/** Стан після рішень: { step, status } — індекс поточного кроку і підсумок (steps — знімок маршруту, decisions — усі рішення) */
function progress(steps, decisions) {
	if (decisions.some((d) => d.decision === "reject")) {
		const r = decisions.find((d) => d.decision === "reject");
		return { step: Number(r.step), status: "rejected" };
	}
	for (let i = 0; i < steps.length; i++) if (openKeys(steps[i], decisions.filter((d) => Number(d.step) === i)).length) return { step: i, status: "pending" };
	return { step: steps.length - 1, status: "approved" };
}

module.exports = { NEEDS, keyOf, pickRoute, openKeys, keyFor, progress };
