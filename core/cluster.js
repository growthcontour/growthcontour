"use strict";

/**
 * Кілька процесів (pm2 cluster): спільний Redis для Socket.IO і один ведучий для фонових задач.
 *
 * Redis (CLUSTER_REDIS=auto, за замовчуванням):
 *   - є пакет @socket.io/redis-adapter і Redis відповідає → Socket.IO через Redis-адаптер, присутність у Redis;
 *   - інакше — як раніше, усе в пам'яті одного процесу (запуск в одному процесі працює без Redis).
 *   off — завжди без Redis.
 *
 * Сесії (sessionStore): у Redis, якщо він доступний, — сесія спільна для всіх процесів (вхід із 2FA не губиться,
 * коли наступний запит потрапив до іншого процесу). Без Redis — у пам'яті цього процесу, як і Socket.IO.
 *
 * Ведучий: процес, що тримає MySQL-блокування GET_LOCK на окремому з'єднанні. Лише він виконує cron-задачі (schedule)
 * і стартові задачі (onLeader: відновлення черг, воркери). Процес упав або втратив з'єднання — MySQL знімає блокування,
 * за LEADER_CHECK_MS ведучим стає інший процес. Перевірка IS_USED_LOCK = CONNECTION_ID() на кожному кроці —
 * процес, що втратив блокування, одразу перестає бути ведучим.
 */
const crypto = require("crypto");
const cron = require("node-cron");
const logging = require("../logging/logging");

const LEADER_CHECK_MS = 15000;
const P = process.env.DB_PREFIX || "";
const LOCK = "gc_leader_" + crypto.createHash("sha1").update(String(process.env.DB_NAME) + "/" + P).digest("hex").slice(0, 32);

let leader = false;
let conn = null;
let timer = null;
const leaderJobs = [];
let leaderJobsDone = false;

function redisOptions() {
	const cfg = require("../config/notifications/config").redis;
	return { host: cfg.host, port: cfg.port, password: cfg.password, db: cfg.db, maxRetriesPerRequest: null, enableReadyCheck: true, lazyConnect: true };
}

/* ─── Redis ─── */

let redisState = null; // null — ще не перевіряли; false — без Redis; { pub, sub, createAdapter }

/** Підключення до Redis для Socket.IO; false — працюємо в одному процесі */
async function redis() {
	if (redisState !== null) return redisState;
	const mode = String(process.env.CLUSTER_REDIS || "auto").toLowerCase();
	if (mode === "off") return (redisState = false);
	let createAdapter;
	try {
		({ createAdapter } = require("@socket.io/redis-adapter"));
	} catch {
		return (redisState = false);
	}
	const IORedis = require("ioredis");
	const pub = new IORedis({ ...redisOptions(), connectTimeout: 3000 });
	pub.on("error", (e) => logging.warn({ module: "cluster", err: e }, "redis"));
	try {
		await pub.connect();
		await pub.ping();
	} catch (e) {
		pub.disconnect();
		logging.warn({ module: "cluster", err: e }, "Redis is not reachable — Socket.IO and presence stay in this process");
		return (redisState = false);
	}
	const sub = pub.duplicate();
	sub.on("error", (e) => logging.warn({ module: "cluster", err: e }, "redis sub"));
	await sub.connect();
	redisState = { pub, sub, createAdapter };
	return redisState;
}

/* ─── Сесії ─── */

/**
 * Сховище express-session. Ключі gc:sess:<префікс БД>:<id>, термін — як у cookie сесії (або 1 доба).
 * Redis перевіряється під час першого звернення; недоступний — сесії в пам'яті процесу (MemoryStore)
 * із щохвилинним прибиранням прострочених.
 */
function sessionStore(session) {
	const KEY = "gc:sess:" + P + ":";
	const DAY = 86400;
	const memory = new Map(); // id → { data, exp }
	const sweep = setInterval(() => {
		const now = Date.now();
		for (const [id, v] of memory) if (v.exp <= now) memory.delete(id);
	}, 60000);
	sweep.unref();

	const ttl = (sess) => {
		const ms = sess && sess.cookie && sess.cookie.maxAge;
		return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms / 1000) : DAY;
	};
	const safeId = (sid) => (typeof sid === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(sid) ? sid : null);

	class Store extends session.Store {
		get(sid, cb) {
			const id = safeId(sid);
			if (!id) return cb(null, null);
			redis()
				.then(async (r) => {
					if (!r) {
						const v = memory.get(id);
						return cb(null, v && v.exp > Date.now() ? JSON.parse(v.data) : null);
					}
					const raw = await r.pub.get(KEY + id);
					cb(null, raw ? JSON.parse(raw) : null);
				})
				.catch((e) => cb(e));
		}
		set(sid, sess, cb = () => {}) {
			const id = safeId(sid);
			if (!id) return cb();
			const data = JSON.stringify(sess);
			const sec = ttl(sess);
			redis()
				.then(async (r) => {
					if (!r) {
						memory.set(id, { data, exp: Date.now() + sec * 1000 });
						return cb();
					}
					await r.pub.set(KEY + id, data, "EX", sec);
					cb();
				})
				.catch((e) => cb(e));
		}
		destroy(sid, cb = () => {}) {
			const id = safeId(sid);
			if (!id) return cb();
			redis()
				.then(async (r) => {
					if (!r) memory.delete(id);
					else await r.pub.del(KEY + id);
					cb();
				})
				.catch((e) => cb(e));
		}
		touch(sid, sess, cb = () => {}) {
			const id = safeId(sid);
			if (!id) return cb();
			const sec = ttl(sess);
			redis()
				.then(async (r) => {
					if (!r) {
						const v = memory.get(id);
						if (v) v.exp = Date.now() + sec * 1000;
						return cb();
					}
					await r.pub.expire(KEY + id, sec);
					cb();
				})
				.catch((e) => cb(e));
		}
	}
	return new Store();
}

/* ─── Ведучий ─── */

async function connect() {
	const mysql = require("mysql2/promise");
	const socket = String(process.env.DB_HOST || "").startsWith("/");
	const c = await mysql.createConnection({
		...(socket ? { socketPath: process.env.DB_HOST } : { host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306) }),
		user: process.env.DB_USER,
		password: process.env.DB_PASSWORD,
		database: process.env.DB_NAME,
		connectTimeout: 10000,
	});
	c.on("error", () => {
		lose("connection lost");
		conn = null;
	});
	return c;
}

function lose(reason) {
	if (!leader) return;
	leader = false;
	logging.warn({ module: "cluster", reason }, "leadership lost");
}

async function tick() {
	try {
		if (!conn) conn = await connect();
		if (leader) {
			const [[r]] = await conn.query("SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS mine", [LOCK]);
			if (Number(r.mine) !== 1) lose("lock is held by another connection");
			return;
		}
		const [[r]] = await conn.query("SELECT GET_LOCK(?, 0) AS l", [LOCK]);
		if (Number(r.l) === 1) {
			leader = true;
			logging.info({ module: "cluster", pid: process.pid }, "this process is the leader: cron jobs and workers run here");
			if (!leaderJobsDone) {
				leaderJobsDone = true;
				for (const fn of leaderJobs) {
					try {
						await fn();
					} catch (e) {
						logging.error({ module: "cluster", err: e }, "leader start-up job failed");
					}
				}
			}
		}
	} catch (e) {
		lose(e.code || e.message);
		if (conn) conn.destroy();
		conn = null;
	}
}

/** Почати вибори ведучого (з server.listen); перша спроба одразу */
async function start() {
	if (timer) return;
	await tick();
	timer = setInterval(tick, LEADER_CHECK_MS);
	timer.unref();
}

/** Задача, яку виконує лише ведучий, один раз — коли процес уперше став ведучим */
function onLeader(fn) {
	leaderJobs.push(fn);
}

/** cron.schedule, що виконує fn лише на ведучому */
function schedule(expression, fn, options) {
	return cron.schedule(
		expression,
		(...a) => {
			if (leader) return fn(...a);
		},
		options
	);
}

module.exports = { start, onLeader, schedule, isLeader: () => leader, redis, sessionStore };