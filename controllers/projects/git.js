"use strict";

/**
 * GitHub і GitLab у проєктах.
 * Підключення: репозиторій, секрет вебхука (зберігається зашифрованим), колонка після злиття PR / MR.
 * Вебхук: POST /api/projects/git/hook/<token>/ — сире тіло (server.js, express.raw).
 *   GitHub: підпис X-Hub-Signature-256 = HMAC-SHA256(секрет, тіло); події push, pull_request, ping.
 *   GitLab: X-Gitlab-Token = секрет; події Push Hook, Merge Request Hook.
 * У повідомленні коміту, назві або гілці PR шукаються номери задач проєкту: КОД-123 (регістр не важливий).
 * Злиття PR / MR переводить згадані задачі в обрану колонку (зміна пишеться в журнал змін з джерелом "external").
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const cryptoHelper = require("../../helpers/crypto");

const P = config.get("configDatabase").prefix;
const TB = { g: `\`${P}projects_git\``, tg: `\`${P}tasks_git\``, t: `\`${P}tasks\``, p: `\`${P}projects\``, s: `\`${P}projects_statuses\`` };
const PROVIDERS = ["github", "gitlab"];

const httpErr = (status, message) => Object.assign(new Error(message), { status });

/* ─── Налаштування ─── */

async function list(idProject) {
	const [rows] = await pool.query(
		`SELECT id, provider, repo_url, token, id_status_merged, active, events, last_event_at, last_error, date_add, secret_cipher IS NOT NULL AS has_secret FROM ${TB.g} WHERE id_project = ? ORDER BY id`,
		[idProject]
	);
	return rows.map((r) => ({ ...r, has_secret: !!r.has_secret, hook_url: hookUrl(r.token) }));
}

function hookUrl(token) {
	const base = String(process.env.APP_URL || process.env.BASE_URL || "").replace(/\/+$/, "");
	return `${base}/api/projects/git/hook/${token}/`;
}

/** Новий секрет повертається один раз — його треба вставити в налаштування вебхука репозиторію */
async function save(idProject, b) {
	const provider = PROVIDERS.includes(b.provider) ? b.provider : null;
	if (!provider) throw httpErr(400, "projects.e.bad");
	const repo = String(b.repo_url || "").trim().slice(0, 255);
	if (!/^https?:\/\/\S+$/i.test(repo)) throw httpErr(400, "projects.e.repo");
	let idStatus = parseInt(b.id_status_merged, 10) || null;
	if (idStatus) {
		const [[s]] = await pool.query(`SELECT id FROM ${TB.s} WHERE id = ? AND id_project = ?`, [idStatus, idProject]);
		if (!s) throw httpErr(400, "projects.e.status");
	}
	if (b.id) {
		const [r] = await pool.query(`UPDATE ${TB.g} SET provider = ?, repo_url = ?, id_status_merged = ?, active = ? WHERE id = ? AND id_project = ?`, [
			provider,
			repo,
			idStatus,
			b.active === false ? 0 : 1,
			b.id,
			idProject,
		]);
		if (!r.affectedRows) throw httpErr(404, "projects.e.not_found");
		if (!b.new_secret) return { ok: true, id: b.id };
	}
	const secret = crypto.randomBytes(24).toString("base64url");
	const enc = cryptoHelper.encrypt(secret);
	let id = b.id;
	if (id) await pool.query(`UPDATE ${TB.g} SET secret_cipher = ?, secret_iv = ?, secret_tag = ? WHERE id = ?`, [enc.cipher, enc.iv, enc.tag, id]);
	else {
		const token = crypto.randomBytes(16).toString("hex");
		const [r] = await pool.query(
			`INSERT INTO ${TB.g} (id_project, provider, repo_url, token, secret_cipher, secret_iv, secret_tag, id_status_merged, active, date_add) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
			[idProject, provider, repo, token, enc.cipher, enc.iv, enc.tag, idStatus]
		);
		id = r.insertId;
	}
	return { ok: true, id, secret };
}

async function remove(idProject, id) {
	await pool.query(`DELETE FROM ${TB.g} WHERE id = ? AND id_project = ?`, [id, idProject]);
	return { ok: true };
}

/** Коміти й PR задачі */
async function forTask(idTask) {
	const [rows] = await pool.query(
		`SELECT tg.kind, tg.ext_id, tg.title, tg.url, tg.author, tg.branch, tg.state, tg.date_event, g.provider
		   FROM ${TB.tg} tg JOIN ${TB.g} g ON g.id = tg.id_git WHERE tg.id_task = ? ORDER BY tg.date_event DESC, tg.id DESC LIMIT 200`,
		[idTask]
	);
	return rows;
}

/* ─── Вебхук ─── */

const safeEq = (a, b) => {
	const x = Buffer.from(String(a || ""));
	const y = Buffer.from(String(b || ""));
	return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** Номери задач у тексті: КОД-123 */
function keysIn(code, ...texts) {
	const re = new RegExp(`\\b${code}-(\\d{1,9})\\b`, "gi");
	const out = new Set();
	for (const t of texts) for (const m of String(t || "").matchAll(re)) out.add(parseInt(m[1], 10));
	return [...out];
}

const dt = (v) => {
	const d = v ? new Date(v) : new Date();
	return Number.isNaN(d.getTime()) ? new Date() : d;
};

/**
 * Обробка вебхука. Повертає { status, body }; помилки підпису — 401, невідомий токен — 404.
 * headers — заголовки запиту (нижній регістр), raw — Buffer тіла.
 */
async function hook(token, headers, raw) {
	if (!/^[a-f0-9]{32}$/.test(String(token))) return { status: 404, body: { ok: false } };
	const [[g]] = await pool.query(`SELECT g.*, p.code FROM ${TB.g} g JOIN ${TB.p} p ON p.id = g.id_project WHERE g.token = ? AND p.deleted_at IS NULL`, [token]);
	if (!g || !g.active) return { status: 404, body: { ok: false } };
	const secret = cryptoHelper.decrypt(g.secret_cipher, g.secret_iv, g.secret_tag);
	const body = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ""));
	let event;
	if (g.provider === "github") {
		const sig = headers["x-hub-signature-256"];
		const expect = "sha256=" + crypto.createHmac("sha256", String(secret || "")).update(body).digest("hex");
		if (!secret || !safeEq(sig, expect)) return fail(g, 401, "signature");
		event = headers["x-github-event"];
	} else {
		if (!secret || !safeEq(headers["x-gitlab-token"], secret)) return fail(g, 401, "token");
		event = headers["x-gitlab-event"];
	}
	let data;
	try {
		data = JSON.parse(body.toString("utf8"));
	} catch {
		return fail(g, 400, "json");
	}
	const refs = [];
	let merged = [];
	if (g.provider === "github" && event === "push") {
		const branch = String(data.ref || "").replace(/^refs\/heads\//, "");
		for (const c of data.commits || []) refs.push({ kind: "commit", ext: c.id, title: c.message, url: c.url, author: (c.author && (c.author.name || c.author.username)) || null, branch, date: c.timestamp, keys: keysIn(g.code, c.message, branch) });
	} else if (g.provider === "github" && event === "pull_request" && data.pull_request) {
		const pr = data.pull_request;
		const state = pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open";
		const keys = keysIn(g.code, pr.title, pr.head && pr.head.ref, pr.body);
		refs.push({ kind: "pr", ext: String(pr.number), title: pr.title, url: pr.html_url, author: pr.user && pr.user.login, branch: pr.head && pr.head.ref, state, date: pr.updated_at, keys });
		if (data.action === "closed" && pr.merged) merged = keys;
	} else if (g.provider === "gitlab" && event === "Push Hook") {
		const branch = String(data.ref || "").replace(/^refs\/heads\//, "");
		for (const c of data.commits || []) refs.push({ kind: "commit", ext: c.id, title: c.message, url: c.url, author: c.author && c.author.name, branch, date: c.timestamp, keys: keysIn(g.code, c.message, branch) });
	} else if (g.provider === "gitlab" && event === "Merge Request Hook" && data.object_attributes) {
		const mr = data.object_attributes;
		const state = mr.state === "merged" ? "merged" : mr.state === "closed" ? "closed" : "open";
		const keys = keysIn(g.code, mr.title, mr.source_branch, mr.description);
		refs.push({ kind: "pr", ext: String(mr.iid), title: mr.title, url: mr.url, author: data.user && (data.user.username || data.user.name), branch: mr.source_branch, state, date: mr.updated_at, keys });
		if (mr.action === "merge" || state === "merged") merged = keys;
	}
	let linked = 0;
	for (const r of refs) {
		if (!r.keys.length) continue;
		const [tasks] = await pool.query(`SELECT id FROM ${TB.t} WHERE id_project = ? AND number IN (?) AND deleted_at IS NULL`, [g.id_project, r.keys]);
		for (const t of tasks) {
			await pool.query(
				`INSERT INTO ${TB.tg} (id_task, id_git, kind, ext_id, title, url, author, branch, state, date_event, date_add) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
				 ON DUPLICATE KEY UPDATE title = VALUES(title), url = VALUES(url), state = VALUES(state), branch = VALUES(branch), date_event = VALUES(date_event)`,
				[t.id, g.id, r.kind, String(r.ext).slice(0, 100), String(r.title || "").slice(0, 500), String(r.url || "").slice(0, 500), String(r.author || "").slice(0, 150) || null, String(r.branch || "").slice(0, 255) || null, r.state || null, dt(r.date)]
			);
			linked++;
		}
	}
	// Злиття: задачі — у колонку після злиття
	let moved = 0;
	if (merged.length && g.id_status_merged) {
		const tasks = require("./tasks");
		const [rows] = await pool.query(`SELECT id FROM ${TB.t} WHERE id_project = ? AND number IN (?) AND deleted_at IS NULL AND (id_status IS NULL OR id_status <> ?)`, [g.id_project, merged, g.id_status_merged]);
		for (const t of rows) {
			try {
				await require("../common/trail").run("external", () => tasks.update(t.id, { id_status: g.id_status_merged }, 0));
				moved++;
			} catch (e) {
				logging.error(e);
			}
		}
	}
	await pool.query(`UPDATE ${TB.g} SET events = events + 1, last_event_at = NOW(), last_error = NULL WHERE id = ?`, [g.id]);
	return { status: 200, body: { ok: true, event: event || null, linked, moved } };
}

async function fail(g, status, why) {
	await pool.query(`UPDATE ${TB.g} SET last_event_at = NOW(), last_error = ? WHERE id = ?`, [why, g.id]).catch(() => {});
	return { status, body: { ok: false } };
}

module.exports = { PROVIDERS, list, save, remove, forTask, hook, keysIn };
