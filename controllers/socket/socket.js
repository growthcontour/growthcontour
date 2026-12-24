"use strict";

const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const connection_pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const prefix = config.get("configDatabase").prefix;
const { jwt: jwtCfg } = config.get("configJWT");
const cluster = require("../../core/cluster");
const logging = require("../../logging/logging");

// Кімнати, прив'язані до конкретного користувача: зайти можна лише у свою
const PERSONAL_ROOM = /^(io_manager_notifications_|io_user_session_|io_manager_)(\d+)$/;

function canJoinRoom(socket, room) {
	if (typeof room !== "string" || !room || room.length > 100) return false;
	const m = room.match(PERSONAL_ROOM);
	return m ? Number(m[2]) === socket.data.userId : true;
}

// Та сама перевірка, що в isAuthenticated: підпис JWT + жива сесія + token_version + активний акаунт
async function authenticateSocket(socket, next) {
	try {
		const match = String(socket.handshake.headers.cookie || "").match(/(?:^|;\s*)access_token=([^;]+)/);
		if (!match) return next(new Error("unauthorized"));

		const decoded = jwt.verify(decodeURIComponent(match[1]), jwtCfg.jwt_secret);
		const [rows] = await connection_pool.query(
			`SELECT u.token_version, u.active, u.tfa_enabled, s.id AS session_id
       FROM \`${prefix}users\` u
       LEFT JOIN \`${prefix}users_sessions\` s
              ON s.sid = ? AND s.id_user = u.id AND s.is_valid = 1 AND s.expires_at > NOW()
       WHERE u.id = ?`,
			[decoded.sid || "", decoded.userId]
		);
		if (!rows.length || rows[0].token_version !== decoded.token_version || !rows[0].session_id || rows[0].active !== 1) {
			return next(new Error("unauthorized"));
		}

		// Група вимагає 2FA, а її не увімкнено — з'єднання немає, як і доступу до сторінок
		if (await require("../authorization/authorization").tfaBlocked(Number(decoded.userId), rows[0].tfa_enabled)) return next(new Error("unauthorized"));

		socket.data.userId = Number(decoded.userId);
		next();
	} catch (err) {
		next(new Error("unauthorized"));
	}
}

let ioInstance;
// Один на процес: Map<socketId, userId> — лише для власних з'єднань (disconnect приходить у той самий процес)
const socketToUser = new Map();

const HEARTBEAT_INTERVAL = 30000; // Клієнт відправляє кожні 30 сек
const HEARTBEAT_TIMEOUT = 35000; // Сервер чекає 35 сек перед офлайн

/* ─── Присутність: хто онлайн ───
 * Одна реалізація з двома сховищами: пам'ять процесу (один процес) або Redis (кілька процесів, core/cluster.js).
 * add / remove / beat / expired повертають, чи змінився стан саме цим викликом, — запис у базу робить рівно один процес.
 * online — локальна копія списку для синхронних isUserOnline / getOnlineUserIds; інші процеси оновлюють її подією gc:presence.
 */
let online = new Set();

const memoryStore = () => {
	const sockets = new Map(); // userId → Set<socketId>
	const beats = new Map(); // userId → ms
	return {
		async add(uid, sid) {
			if (!sockets.has(uid)) sockets.set(uid, new Set());
			sockets.get(uid).add(sid);
			const first = !beats.has(uid);
			beats.set(uid, Date.now());
			return first;
		},
		async beat(uid) {
			const first = !beats.has(uid);
			beats.set(uid, Date.now());
			return first;
		},
		async remove(uid, sid) {
			const set = sockets.get(uid);
			if (set) set.delete(sid);
			if (set && set.size) return false;
			sockets.delete(uid);
			return beats.delete(uid);
		},
		async expired(cutoff) {
			const out = [];
			for (const [uid, at] of beats) {
				if (at < cutoff) {
					beats.delete(uid);
					sockets.delete(uid);
					out.push(uid);
				}
			}
			return out;
		},
		async list() {
			return [...beats.keys()];
		},
	};
};

const redisStore = (r) => {
	const K = `gc:${prefix}presence`;
	const BEAT = K + ":beat";
	const S = (uid) => `${K}:s:${uid}`;
	return {
		async add(uid, sid) {
			const res = await r.multi().sadd(S(uid), sid).expire(S(uid), 86400).zadd(BEAT, Date.now(), String(uid)).exec();
			return Number(res[2][1]) === 1;
		},
		async beat(uid) {
			return Number(await r.zadd(BEAT, Date.now(), String(uid))) === 1;
		},
		async remove(uid, sid) {
			const res = await r.multi().srem(S(uid), sid).scard(S(uid)).exec();
			if (Number(res[1][1]) > 0) return false;
			return Number(await r.zrem(BEAT, String(uid))) === 1;
		},
		async expired(cutoff) {
			const ids = await r.zrangebyscore(BEAT, 0, cutoff);
			const out = [];
			for (const id of ids) {
				// zrem повертає 1 лише одному процесу — він і записує "офлайн"
				if (Number(await r.zrem(BEAT, id)) === 1) {
					await r.del(S(id));
					out.push(Number(id));
				}
			}
			return out;
		},
		async list() {
			return (await r.zrange(BEAT, 0, -1)).map(Number);
		},
	};
};

let store = memoryStore();
let shared = false;

async function refresh() {
	online = new Set((await store.list()).map(Number));
	return online;
}

function isUserOnline(userId) {
	return online.has(Number(userId));
}

function getOnlineUserIds() {
	return Array.from(online);
}

/** Список змінився: оновити копію, сказати іншим процесам і браузерам */
async function changed() {
	await refresh();
	if (!ioInstance) return;
	if (shared) ioInstance.serverSideEmit("gc:presence");
	ioInstance.emit("users:online", getOnlineUserIds());
}

async function markOnline(userId) {
	try {
		await connection_pool.query(
			`UPDATE \`${prefix}users\`
			 SET date_last_login   = NOW(),
			     date_online_since = COALESCE(date_online_since, NOW())
			 WHERE id = ?`,
			[userId]
		);
	} catch (err) {
		logging.warn({ module: "socket", err }, "presence: mark online");
	}
}

async function markOffline(userId, keepSince) {
	try {
		await connection_pool.query(
			keepSince
				? `UPDATE \`${prefix}users\` SET date_last_seen = NOW() WHERE id = ?`
				: `UPDATE \`${prefix}users\` SET date_last_seen = NOW(), date_online_since = NULL WHERE id = ?`,
			[userId]
		);
	} catch (err) {
		logging.warn({ module: "socket", err }, "presence: mark offline");
	}
}

/** Кілька процесів: Redis-адаптер і спільна присутність; без Redis — усе лишається в цьому процесі */
async function attachCluster() {
	try {
		const r = await cluster.redis();
		if (!r) return;
		ioInstance.adapter(r.createAdapter(r.pub, r.sub));
		const old = await store.list();
		store = redisStore(r.pub);
		shared = true;
		// З'єднання, що прийшли до підключення Redis
		for (const [sid, uid] of socketToUser) await store.add(uid, sid);
		if (old.length) await changed();
		ioInstance.on("gc:presence", () => refresh().catch(() => {}));
		await refresh();
		logging.info({ module: "socket" }, "Socket.IO: Redis adapter, presence shared between processes");
	} catch (err) {
		logging.error({ module: "socket", err }, "Socket.IO: Redis adapter failed — this process works alone");
	}
}

/**
 * Лише той самий сайт: браузер шле Origin, і його хост має збігатись із Host запиту, APP_URL або CORS_ORIGINS.
 * Віджет вебчату працює в iframe з нашого домену — сторонні сайти до сокетів напряму не підключаються.
 */
function allowRequest(req, cb) {
	const origin = req.headers.origin;
	if (!origin) return cb(null, true);
	let host;
	try {
		host = new URL(origin).host;
	} catch {
		return cb(null, false);
	}
	const allowed = new Set([String(req.headers.host || "")]);
	for (const u of [process.env.APP_URL, ...String(process.env.CORS_ORIGINS || "").split(",")]) {
		try {
			if (u && u.trim()) allowed.add(new URL(u.trim()).host);
		} catch {
			// не URL — пропускаємо
		}
	}
	cb(null, allowed.has(host));
}

function setupSocketIO(server) {
	ioInstance = new Server(server, { allowRequest });

	// Основний простір (CRM) — лише для залогінених. /webchat має власну логіку.
	ioInstance.use(authenticateSocket);
	attachCluster();

	// ── Тік кожні 30 секунд ───────────────────────────────────────────────────
	// 1. Хто не надсилав heartbeat довше HEARTBEAT_TIMEOUT — офлайн (записує той процес, що зняв позначку)
	// 2. users:online усім — клієнт оновить час онлайн і офлайн; у кількох процесах розсилає лише ведучий
	setInterval(async () => {
		try {
			const gone = await store.expired(Date.now() - HEARTBEAT_TIMEOUT);
			for (const uid of gone) await markOffline(uid, false);
			if (gone.length) await changed();
			else if (!shared || cluster.isLeader()) {
				await refresh();
				ioInstance.emit("users:online", getOnlineUserIds());
			}
		} catch (err) {
			logging.warn({ module: "socket", err }, "presence tick");
		}
	}, HEARTBEAT_INTERVAL).unref();

	ioInstance.on("connection", (socket) => {
		// ── Юзер онлайн ───────────────────────────────────────────────────────
		socket.on("user:online", async () => {
			try {
				const userId = socket.data.userId;
				socketToUser.set(socket.id, userId);
				if (await store.add(userId, socket.id)) await markOnline(userId);
				await changed();
			} catch (err) {
				logging.warn({ module: "socket", err }, "presence: online");
			}
		});

		// ── Heartbeat від клієнта (після тайм-ауту — знову онлайн) ─────────────
		socket.on("heartbeat", async () => {
			try {
				const userId = socket.data.userId;
				if (!socketToUser.has(socket.id)) return;
				if (await store.beat(userId)) {
					await store.add(userId, socket.id);
					await markOnline(userId);
					await changed();
				}
			} catch (err) {
				logging.warn({ module: "socket", err }, "presence: heartbeat");
			}
		});

		socket.on("joinRoom", (payload) => {
			const room = payload && payload.room;
			if (canJoinRoom(socket, room)) socket.join(room);
		});
		socket.on("room", (room) => {
			if (canJoinRoom(socket, room)) socket.join(room);
		});

		socket.on("getRooms", () => socket.emit("roomsList", Array.from(socket.rooms)));

		// ── Живе блокування редагування товарів ─────────────────────────────
		require("../catalog/products/edit-lock").bindSocket(ioInstance, socket);

		// ── Чат компанії: особиста кімната io_chat_<id> і "друкує…" ───────
		require("../chat/realtime").bindSocket(ioInstance, socket);

		// ── Відключення ───────────────────────────────────────────────────────
		socket.on("disconnect", async () => {
			const userId = socketToUser.get(socket.id);
			if (!userId) return;
			socketToUser.delete(socket.id);
			try {
				// Останнє з'єднання — одразу date_last_seen; date_online_since лишається до тайм-ауту,
				// щоб оновлення сторінки не скидало час "онлайн з"
				if (await store.remove(userId, socket.id)) await markOffline(userId, true);
				await changed();
			} catch (err) {
				logging.warn({ module: "socket", err }, "presence: disconnect");
			}
		});
	});

	// ── Web-chat namespace (ізольований від CRM-io) ───────────────────────────
	// Клієнти віджета з чужих сайтів живуть тут, окремо від операторських подій CRM.
	try {
		const webChat = require("../../routes/contact-center/web-chat/web-chat");
		if (webChat && typeof webChat.bindSocket === "function") {
			webChat.bindSocket(ioInstance.of("/webchat"));
		}
	} catch (err) {}

	return ioInstance;
}

module.exports = {
	setupSocketIO,
	getIO: () => ioInstance,
	isUserOnline,
	getOnlineUserIds,
};