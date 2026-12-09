"use strict";

/**
 * Перевірки стану для балансувальника, pm2, Docker, моніторингу:
 *   GET /healthz — процес живий (завжди 200, без звернень до бази);
 *   GET /readyz  — готовий приймати запити: MySQL відповідає, Redis (якщо увімкнено), резервна копія не прострочена; 200 або 503;
 *   GET /metrics — метрики у форматі Prometheus: лише з localhost або з Authorization: Bearer METRICS_TOKEN, інакше 404.
 * Відповіді без секретів і внутрішніх деталей (лише ok / fail по кожній перевірці).
 */
const express = require("express");
const router = express.Router();
const pool = require("../../config/database/connection_pool");

const nocache = (res) => res.set("Cache-Control", "no-store");
const local = (req) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) && !req.headers["x-forwarded-for"];
const allowed = (req) => local(req) || (process.env.METRICS_TOKEN && req.headers.authorization === "Bearer " + process.env.METRICS_TOKEN);

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

router.get("/healthz", (req, res) => {
	nocache(res);
	res.json({ status: "ok", uptime_sec: Math.round(process.uptime()) });
});

async function checks() {
	const out = {};
	const t = Date.now();
	try {
		await withTimeout(pool.query("SELECT 1"), 3000);
		out.mysql = { ok: true, ms: Date.now() - t };
	} catch {
		out.mysql = { ok: false };
	}
	try {
		const r = await withTimeout(require("../../core/cluster").redis(), 3000);
		if (r) {
			const t2 = Date.now();
			await withTimeout(r.pub.ping(), 2000);
			out.redis = { ok: true, ms: Date.now() - t2 };
		}
	} catch {
		out.redis = { ok: false };
	}
	const b = require("../../controllers/common/backup").status();
	if (b && String(process.env.BACKUP_ENABLED || "true").toLowerCase() !== "false") {
		// Остання вдала копія старша за 2 доби — попередження (на готовність не впливає)
		const age = b.last_ok_at ? (Date.now() - new Date(b.last_ok_at).getTime()) / 3600000 : null;
		out.backup = { ok: age !== null && age < 48, warn_only: true, age_hours: age === null ? null : Math.round(age) };
	}
	out.leader = { ok: true, is_leader: require("../../core/cluster").isLeader(), warn_only: true };
	return out;
}

router.get("/readyz", async (req, res) => {
	nocache(res);
	const c = await checks();
	const ready = Object.values(c).every((x) => x.ok || x.warn_only);
	res.status(ready ? 200 : 503).json({ status: ready ? "ok" : "fail", checks: c });
});

router.get("/metrics", async (req, res) => {
	if (!allowed(req)) return res.status(404).end();
	nocache(res);
	const m = require("../../logging/metrics").snapshot();
	const mem = process.memoryUsage();
	const c = await checks();
	const lines = [];
	const metric = (name, help, type, rows) => {
		lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
		for (const [labels, v] of rows) lines.push(`${name}${labels ? "{" + labels + "}" : ""} ${Number(v) || 0}`);
	};
	const q = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	metric("gc_up", "Process is running", "gauge", [["", 1]]);
	metric("gc_uptime_seconds", "Process uptime", "gauge", [["", process.uptime()]]);
	metric("gc_memory_bytes", "Process memory", "gauge", [
		['type="rss"', mem.rss],
		['type="heap_used"', mem.heapUsed],
	]);
	metric("gc_event_loop_delay_ms", "Event loop delay", "gauge", [
		['q="mean"', m.loop.mean],
		['q="p99"', m.loop.p99],
	]);
	metric("gc_check_ok", "Readiness checks (1 ok, 0 fail)", "gauge", Object.entries(c).map(([k, v]) => [`check="${q(k)}"`, v.ok ? 1 : 0]));
	metric("gc_leader", "This process is the leader (cron, workers)", "gauge", [["", c.leader.is_leader ? 1 : 0]]);
	metric("gc_db_pool_connections", "MySQL pool", "gauge", Object.entries(m.pools).flatMap(([name, p]) => (p ? [[`pool="${q(name)}",state="all"`, p.all], [`pool="${q(name)}",state="free"`, p.free], [`pool="${q(name)}",state="queue"`, p.queue]] : [])));
	metric("gc_http_requests_total", "HTTP requests by route since start", "counter", m.routes.map((r) => [`method="${q(r.method)}",route="${q(r.route)}"`, r.count]));
	metric("gc_http_errors_total", "HTTP 5xx by route since start", "counter", m.routes.map((r) => [`method="${q(r.method)}",route="${q(r.route)}"`, r.err5]));
	metric("gc_http_request_p95_ms", "HTTP p95 latency by route", "gauge", m.routes.map((r) => [`method="${q(r.method)}",route="${q(r.route)}"`, r.p95]));
	try {
		const P = require("../../config/config").get("configDatabase").prefix;
		const queue = async (name, sql) => {
			try {
				const [[r]] = await pool.query(sql);
				return [`queue="${name}"`, r.n];
			} catch {
				return null;
			}
		};
		const rows = (
			await Promise.all([
				queue("webhooks", `SELECT COUNT(*) AS n FROM \`${P}api_webhooks_deliveries\` WHERE status = 'pending'`),
				queue("automations_waiting", `SELECT COUNT(*) AS n FROM \`${P}automations_runs\` WHERE status = 'waiting'`),
				queue("mailing", `SELECT COUNT(*) AS n FROM \`${P}mailing_queue\` WHERE status = 'pending'`),
			])
		).filter(Boolean);
		metric("gc_queue_pending", "Pending items in background queues", "gauge", rows);
	} catch {
		// метрики черг — необов'язкові
	}
	const b = require("../../controllers/common/backup").status();
	if (b) metric("gc_backup_last_ok_timestamp", "Unix time of the last successful backup", "gauge", [["", b.last_ok_at ? Math.floor(new Date(b.last_ok_at).getTime() / 1000) : 0]]);
	res.set("Content-Type", "text/plain; version=0.0.4; charset=utf-8").send(lines.join("\n") + "\n");
});

module.exports = router;