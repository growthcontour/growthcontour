/**
 * Service worker системи (scope "/"): web-push сповіщення + PWA (встановлення, робота без мережі).
 *
 * Кеш:
 *   - сторінки не кешуються (дані користувача): мережа, а без мережі — сторінка /offline/ (кешується при встановленні);
 *   - статичні файли системи (/assets/, /socket.io/socket.io.min.js) — "з кешу, оновлюючи у фоні";
 *   - бібліотеки з CDN SW не чіпає: їх кешує сам браузер, а запит із SW до чужого домену блокує CSP (connect-src);
 *   - API, вебхуки, завантаження, сокети — лише мережа, без кешу.
 * Нова версія (VERSION) прибирає старі кеші. Вихід із системи — сторінка просить SW очистити кеш (повідомлення "clear").
 */
const VERSION = "gc-v2";
const STATIC = VERSION + "-static";
const ASSETS = VERSION + "-assets";
const OFFLINE_URL = "/offline/";
const PRECACHE = [OFFLINE_URL, "/assets/images/favicon/android-chrome-192x192.png", "/assets/images/favicon/android-chrome-512x512.png"];
const MAX_ASSETS = 300;

self.addEventListener("install", (event) => {
	event.waitUntil(
		caches
			.open(STATIC)
			.then((c) => c.addAll(PRECACHE))
			.then(() => self.skipWaiting())
	);
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((k) => !k.startsWith(VERSION + "-")).map((k) => caches.delete(k))))
			.then(() => self.clients.claim())
	);
});

self.addEventListener("message", (event) => {
	if (event.data === "clear") event.waitUntil(caches.delete(ASSETS));
	if (event.data === "skipWaiting") self.skipWaiting();
});

/** Кеш статики не росте безмежно: найстаріші записи видаляються */
async function trim(cache) {
	const keys = await cache.keys();
	for (let i = 0; i < keys.length - MAX_ASSETS; i++) await cache.delete(keys[i]);
}

function isAsset(url) {
	if (url.origin !== self.location.origin) return false;
	return url.pathname.startsWith("/assets/") || url.pathname === "/socket.io/socket.io.min.js";
}

self.addEventListener("fetch", (event) => {
	const req = event.request;
	if (req.method !== "GET") return;
	const url = new URL(req.url);

	// Сторінки: мережа; без мережі — офлайн-сторінка
	if (req.mode === "navigate") {
		event.respondWith(fetch(req).catch(() => caches.match(OFFLINE_URL).then((r) => r || Response.error())));
		return;
	}

	if (!isAsset(url)) return;
	// Статика: відповідь з кешу одразу, свіжа версія — у кеш для наступного разу
	event.respondWith(
		caches.open(ASSETS).then(async (cache) => {
			const hit = await cache.match(req);
			const net = fetch(req)
				.then((res) => {
					if (res && (res.ok || res.type === "opaque")) {
						cache.put(req, res.clone()).then(() => trim(cache));
					}
					return res;
				})
				.catch(() => hit || Response.error());
			// respondWith завжди отримує Response, ніколи undefined
			return hit || net;
		})
	);
});

/* ─── Web-push ─── */

self.addEventListener("push", (event) => {
	let data = {};
	try {
		data = event.data ? event.data.json() : {};
	} catch (e) {}

	const title = data.title || "Growth Contour";
	const options = {
		body: data.body || "",
		icon: data.icon || "/assets/images/favicon/android-chrome-192x192.png",
		badge: data.badge || "/assets/images/favicon/favicon-32x32.png",
		data: { url: data.url || "/" },
		tag: data.tag,
		renotify: !!data.tag,
	};

	event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const target = (event.notification.data && event.notification.data.url) || "/";

	event.waitUntil(
		clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
			for (const c of list) {
				if (c.url.includes(target) && "focus" in c) return c.focus();
			}
			if (clients.openWindow) return clients.openWindow(target);
		})
	);
});