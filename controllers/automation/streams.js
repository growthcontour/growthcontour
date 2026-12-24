"use strict";

/**
 * Автоматизації: події, які рушій знаходить у таблицях сам. Потрібні там, де запис змінюють у багатьох місцях і всередині
 * чужих транзакцій (гроші, проводки, документи, ПН / РК): код розділу нічого не викликає, а подія бачить лише збережене.
 *
 *   provider.watch  — створення записів і зміна їхнього стану, раз на хвилину:
 *     { table, id, state, at, where, baseline, prune, on(prev, state) → [{ event, extra }] }
 *       at        — вираз з часом останньої зміни; рядки читаються за ним від попередньої перевірки із запасом OVERLAP_S;
 *       baseline  — запам'ятати стани всіх наявних записів (невеликі таблиці): інакше стара картка здалася б новою;
 *       prune     — великі таблиці, де подія видна з самого рядка: стани зберігаються лише добу.
 *   provider.levels — "настав стан" (залишок нижчий за межу): { подія: rule → [id усіх записів, що зараз у цьому стані] }.
 *     Подія — коли запис з'явився в переліку; повториться, якщо він звідти вийшов і повернувся.
 *
 * Перевірка йде, лише коли на події сутності є ввімкнена автоматизація або вебхук. Перший прохід запам'ятовує теперішній стан
 * і подій не дає: стара історія автоматизацію не запускає.
 *
 *   <prefix>automations_state — scope: "w:<сутність>" стани записів, "c:<сутність>" час перевірки, "l:<автоматизація>:<подія>" перелік,
 *                                 "rq:<автоматизація>:…" сьогоднішня чернетка заявки (accounting/stock.js)
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const S = `\`${P}automations_state\``;
const OVERLAP_S = 120;
const PAGE = 500;
const MAX_PAGES = 400;
const MAX_LEVEL = 20000;

let schema = null;
function ready() {
	if (!schema)
		schema = pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${S} (
				scope VARCHAR(96) NOT NULL,
				id_entity BIGINT UNSIGNED NOT NULL,
				state VARCHAR(64) NOT NULL DEFAULT '',
				date_edit DATETIME NOT NULL,
				PRIMARY KEY (scope, id_entity)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Автоматизації: відомі стани записів'`
			)
			.catch((e) => {
				schema = null;
				throw e;
			});
	return schema;
}

const clear = (scope) => pool.query(`DELETE FROM ${S} WHERE scope = ?`, [scope]);
/** Автоматизацію вимкнено або видалено: переліки рівнів забуваються */
async function forget(idRule) {
	await ready();
	await pool.query(`DELETE FROM ${S} WHERE scope LIKE ? OR scope LIKE ?`, [`l:${Number(idRule)}:%`, `rq:${Number(idRule)}:%`]);
}
async function put(scope, rows) {
	for (let i = 0; i < rows.length; i += 1000)
		await pool.query(`INSERT INTO ${S} (scope, id_entity, state, date_edit) VALUES ? ON DUPLICATE KEY UPDATE state = VALUES(state), date_edit = VALUES(date_edit)`, [rows.slice(i, i + 1000).map((r) => [scope, r.id, String(r.state == null ? "" : r.state).slice(0, 64), r.at])]);
}

/** Події зміни стану: рядки з попереднім станом → [{ id, event, extra }] (без бази) */
function diff(w, rows, prev) {
	const out = [];
	for (const r of rows) {
		const old = prev.has(Number(r.id)) ? prev.get(Number(r.id)) : null;
		const state = String(r.state == null ? "" : r.state);
		if (old === state) continue;
		for (const e of w.on(old, state)) out.push({ id: Number(r.id), event: e.event, extra: { to: state, from: old, ...(e.extra || {}) } });
	}
	return out;
}
/** Перелік рівня: хто додався і хто вийшов (без бази) */
function levelDiff(before, now) {
	const a = new Set(before.map(Number));
	const b = new Set(now.map(Number));
	return { added: [...b].filter((x) => !a.has(x)), gone: [...a].filter((x) => !b.has(x)) };
}

async function watch(provider, emit) {
	const w = provider.watch;
	if (provider.ready) await provider.ready();
	const [cs, ws] = [`c:${provider.key}`, `w:${provider.key}`];
	const [[{ now }]] = await pool.query(`SELECT DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s') AS now`);
	const [[cur]] = await pool.query(`SELECT state FROM ${S} WHERE scope = ? AND id_entity = 0`, [cs]);
	const where = w.where ? ` AND ${w.where}` : "";
	if (!cur) {
		await clear(ws);
		if (w.baseline) await pool.query(`INSERT IGNORE INTO ${S} (scope, id_entity, state, date_edit) SELECT ?, ${w.id}, COALESCE(${w.state}, ''), NOW() FROM ${w.table} WHERE 1 = 1${where}`, [ws]);
		// Рядки за час запасу: вони вже були до початку спостереження
		else await pool.query(`INSERT IGNORE INTO ${S} (scope, id_entity, state, date_edit) SELECT ?, ${w.id}, COALESCE(${w.state}, ''), NOW() FROM ${w.table} WHERE ${w.at} >= ? - INTERVAL ${OVERLAP_S * 2} SECOND${where}`, [ws, now]);
		await put(cs, [{ id: 0, state: now, at: now }]);
		return 0;
	}
	let n = 0;
	let [at, id] = [null, 0];
	for (let page = 0; page < MAX_PAGES; page++) {
		const [rows] = await pool.query(
			`SELECT ${w.id} AS id, COALESCE(${w.state}, '') AS state, DATE_FORMAT(${w.at}, '%Y-%m-%d %H:%i:%s') AS at FROM ${w.table}
			  WHERE ${at ? `(${w.at} > ? OR (${w.at} = ? AND ${w.id} > ?))` : `${w.at} >= ? - INTERVAL ${OVERLAP_S} SECOND`}${where} ORDER BY ${w.at}, ${w.id} LIMIT ${PAGE}`,
			at ? [at, at, id] : [cur.state]
		);
		if (!rows.length) break;
		const [old] = await pool.query(`SELECT id_entity, state FROM ${S} WHERE scope = ? AND id_entity IN (?)`, [ws, rows.map((r) => r.id)]);
		const events = diff(w, rows, new Map(old.map((x) => [Number(x.id_entity), x.state])));
		// Стан записується до запуску: після падіння подія не повториться, дія не виконається двічі
		await put(ws, rows.map((r) => ({ id: r.id, state: r.state, at: now })));
		for (const e of events) (await emit(provider.key, e.event, e.id, e.extra), n++);
		({ at, id } = rows[rows.length - 1]);
		if (rows.length < PAGE) {
			at = null;
			break;
		}
	}
	// Не встигли прочитати все — наступний прохід продовжить з останнього прочитаного рядка
	await put(cs, [{ id: 0, state: at || now, at: now }]);
	if (w.prune) await pool.query(`DELETE FROM ${S} WHERE scope = ? AND date_edit < NOW() - INTERVAL 1 DAY LIMIT 20000`, [ws]);
	return n;
}

/** Рівні однієї автоматизації: run(id, ref) — запустити її для запису */
async function levels(provider, rule, event, run) {
	await ready();
	if (provider.ready) await provider.ready();
	const scope = `l:${rule.id}:${event}`;
	const now = (await provider.levels[event](rule)).map(Number).slice(0, MAX_LEVEL);
	const [[{ at }]] = await pool.query(`SELECT DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s') AS at`);
	const [old] = await pool.query(`SELECT id_entity FROM ${S} WHERE scope = ? AND id_entity > 0`, [scope]);
	// Позначка налаштувань тригера: змінили межу — перелік запам'ятовується наново
	const mark = require("crypto").createHash("md5").update(JSON.stringify([rule.compiled.params, rule.compiled.filter])).digest("hex");
	const [[m]] = await pool.query(`SELECT state FROM ${S} WHERE scope = ? AND id_entity = 0`, [scope]);
	if (!m || m.state !== mark) {
		await clear(scope);
		await put(scope, [{ id: 0, state: mark, at }, ...now.map((id) => ({ id, state: "1", at }))]);
		return 0;
	}
	const { added, gone } = levelDiff(old.map((x) => x.id_entity), now);
	if (gone.length) await pool.query(`DELETE FROM ${S} WHERE scope = ? AND id_entity IN (?)`, [scope, gone]);
	await put(scope, added.map((id) => ({ id, state: "1", at })));
	for (const id of added) await run(id, `lvl:${at}`);
	return added.length;
}

/**
 * Прохід за всіма сутностями. subscribed(key) — чи є на події сутності ввімкнена автоматизація або вебхук;
 * без них спостереження зупиняється, і наступне починається з нового знімка.
 */
async function tick(providers, subscribed, emit) {
	await ready();
	const [on] = await pool.query(`SELECT scope FROM ${S} WHERE scope LIKE 'c:%' AND id_entity = 0`);
	const active = new Set(on.map((x) => x.scope));
	for (const p of Object.values(providers)) {
		if (!p.watch) continue;
		try {
			if (await subscribed(p.key, p.watch.events)) await watch(p, emit);
			else if (active.has(`c:${p.key}`)) (await clear(`c:${p.key}`), await clear(`w:${p.key}`));
		} catch (e) {
			logging.error({ module: "automation", entity: p.key, err: e }, "watch failed");
		}
	}
}

module.exports = { ready, tick, levels, forget, _test: { diff, levelDiff, watch } };
