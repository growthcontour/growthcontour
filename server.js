const BUSINESS_TZ = require("./core/timezone").TZ;
/**
 * =====================================================
 * ГОЛОВНИЙ ФАЙЛ ДОДАТКУ (server.js)
 * =====================================================
 * Відповідає за:
 * - Ініціалізацію Express додатку
 * - Налаштування middleware
 * - Підключення маршрутів
 * - Запуск HTTP сервера
 * - Планування cron-задач
 * =====================================================
 */

// Запуск: .env (секрети, префікс), MySQL, установка бази й адміністратора — до всього іншого (ensure-env.js)
require("./ensure-env").ensureEnv();

// Журнал: console.*, необроблені помилки процесу → logs/ (app, error, http) і "Стан системи"
const logging = require("./logging/logging");
logging.install();

// ─── ІМПОРТ ЗАЛЕЖНОСТЕЙ ────────────────────────────────
const express = require("express");
const http = require("http");
const path = require("path");
const cookieParser = require("cookie-parser");
const compression = require("compression");
// Кілька процесів: ведучий виконує cron-задачі й воркери, Socket.IO через Redis (core/cluster.js)
const cluster = require("./core/cluster");

const helmet = require("helmet");
const session = require("express-session");

// Внутрішні модулі
const i18n = require("./config/i18n/i18n");
const loadLanguages = require("./middlewares/languages");
const corsHandler = require("./middlewares/cors/cors");

// Система модулів
const moduleManager = require("./core/modules/modules-manager.js");

// ─── ІНІЦІАЛІЗАЦІЯ EXPRESS ДОДАТКУ ────────────────────
const app = express();

// Довіряємо ЛИШЕ довіреному проксі (Nginx/Cloudflare перед додатком).
app.set("trust proxy", 1);

// Захисні HTTP-заголовки (HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy тощо) — усі типові заголовки Helmet.
// Типову політику CSP Helmet одразу замінює middlewares/csp.js: політика з nonce, режим CSP_MODE у .env
app.use(
	helmet({
		strictTransportSecurity: { maxAge: 31536000, includeSubDomains: true },
		referrerPolicy: { policy: "strict-origin-when-cross-origin" },
	})
);
const csp = require("./middlewares/csp");
csp.installEjs(require("ejs"));
app.use(csp.middleware);
// Звіти браузера про порушення CSP — до сесій, авторизації й лімітів
app.post(csp.REPORT_PATH, express.json({ type: ["application/csp-report", "application/reports+json", "application/json"], limit: "64kb" }), csp.reportHandler);

// Id запиту, контекст журналу, метрики, повільні / невдалі запити → logs/http
app.use(require("./logging/request"));
// Перевірки стану й метрики (/healthz, /readyz, /metrics) — до сесій, авторизації й лімітів
app.use("/", require("./routes/system/health"));
// Сторінка помилки: справжній код відповіді (403 / 404 / 500) і Request ID — без передачі в кожному маршруті
app.use((req, res, next) => {
	const render = res.render.bind(res);
	res.render = (view, opts, cb) => {
		if (view === "pages/error/404") {
			if (typeof opts === "function") [cb, opts] = [opts, {}];
			opts = { status: res.statusCode >= 400 ? res.statusCode : 404, request_id: req.id, ...(opts || {}) };
		}
		return render(view, opts, cb);
	};
	next();
});

// ─── СТВОРЕННЯ HTTP СЕРВЕРА ───────────────────────────
const server = http.createServer(app);

// ─── ІНІЦІАЛІЗАЦІЯ SOCKET.IO ──────────────────────────
const { setupSocketIO, getIO } = require("./controllers/socket/socket");
const io = setupSocketIO(server);

// ─── ІНІЦІАЛІЗАЦІЯ VIBER БОТА ─────────────────────────
const viber_bot = require("./routes/contact-center/viber/viber");
app.use("/viber/webhook/", viber_bot.middleware());

// ─── ЗАВАНТАЖЕННЯ КОНФІГУРАЦІЇ ────────────────────────
const config = require("./config/config");
const configServer = config.get("configServer");

// ═══════════════════════════════════════════════════════
// НАЛАШТУВАННЯ БАЗОВИХ MIDDLEWARE
// ═══════════════════════════════════════════════════════

// ─── ПАРСИНГ ТІЛА ЗАПИТУ ──────────────────────────────
// Форми: лише плоскі поля (extended: false — без вкладених об'єктів і масивів), обмеження розміру й кількості полів
app.use(express.urlencoded({ extended: false, limit: "300kb", parameterLimit: 1000 }));
// Сире тіло лише для IG-вебхука — потрібне для перевірки підпису Meta.
// Обов'язково ДО express.json(), інакше req.body стане об'єктом і підпис не зійдеться.
app.use("/api/contact-center/webhook/instagram", express.raw({ type: "*/*" }));
app.use("/api/contact-center/webhook/facebook", express.raw({ type: "*/*" }));
// Monobank: підпис X-Sign рахується від сирого тіла вебхука
app.use("/api/module/monobank/webhook", express.raw({ type: "*/*", limit: "100kb" }));
// "Покупка частинами" monobank: підпис HMAC-SHA256 рахується від сирого тіла
app.use("/api/module/monobank/parts/callback", express.raw({ type: "*/*", limit: "100kb" }));
// Вебхуки GitHub / GitLab проєктів: підпис HMAC-SHA256 рахується від сирого тіла
app.use("/api/projects/git/hook", express.raw({ type: "*/*", limit: "5mb" }));
// Checkbox: підпис x-request-signature рахується від сирого тіла вебхука
app.use("/api/module/checkbox/webhook", express.raw({ type: "*/*", limit: "2mb" }));

// Налаштування документів: шаблони й зображення (логотип, підпис, печатка) більші за звичайні запити
app.use("/api/settings/documents", express.json({ limit: "2mb" }));
// Організації: логотип, підпис і печатка (до 400 КБ кожне, base64)
app.use("/api/settings/organizations", express.json({ limit: "2mb" }));
// Облік UA, звітність: файли Кабінету платника і скани листів ДПС до 5 МБ (base64)
app.use("/api/module/accountingUA/reports", express.json({ limit: "8mb" }));
// Бюджет: до 3000 рядків по 12 сум і кількостей
app.use("/api/finance/budgets", express.json({ limit: "4mb" }));
// Онлайн-підпис документа: зображення підпису до 300 КБ (routes/orders/documents.js)
app.use("/sign", express.json({ limit: "600kb" }));
app.use(express.json({ limit: "300kb" }));
// Базовий захист вхідних даних для всіх маршрутів (prototype pollution, глибина, розмір, форма query)
app.use(require("./middlewares/input-guard"));

// ─── СТИСНЕННЯ ВІДПОВІДЕЙ ─────────────────────────────
app.use(compression());

// ─── СТАТИЧНІ ФАЙЛИ ──────────────────────────────────
const assetsPath = path.join(__dirname, "assets");

// Імпорти розсилки (персональні дані) і звіти — ніколи не віддаються статикою.
// Шлях декодується і нормалізується, щоб %2F, ./ та \ не обходили перевірку.
app.use("/assets", (req, res, next) => {
	let p;
	try {
		p = path.posix.normalize(decodeURIComponent(req.path).replace(/\\/g, "/")).toLowerCase();
	} catch (e) {
		return res.status(400).end();
	}
	if (/^\/mailing\/(imports|reports)(\/|$)/.test(p)) return res.status(404).end();
	next();
});
app.use("/assets", express.static(assetsPath));

// Service worker для web-push має віддаватись із кореня, щоб мати scope "/"
app.get("/sw-push.js", (req, res) => {
	res.set("Content-Type", "application/javascript; charset=utf-8");
	res.set("Service-Worker-Allowed", "/");
	res.set("Cache-Control", "no-cache");
	res.sendFile(path.join(assetsPath, "js", "sw-push.js"));
});

// Вкладення контакт-центру
app.use(
	"/uploads",
	express.static(path.join(__dirname, "public", "uploads"), {
		maxAge: "7d",
		// Файли приходять від сторонніх користувачів — віддаємо як завантаження,
		// а не виконуємо в контексті домену
		setHeaders: function (res) {
			res.setHeader("X-Content-Type-Options", "nosniff");
			res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
		},
	})
);

// ─── COOKIES ТА CORS ─────────────────────────────────
app.use(cookieParser());

// CSRF: запити, що змінюють дані з cookie авторизації, — лише з самої системи (middlewares/csrf.js)
app.use(require("./middlewares/csrf"));

app.use(corsHandler);

// Серверні сесії
app.use(
	session({
		secret: process.env.SESSION_SECRET,
		name: "sid",
		// Спільне сховище для всіх процесів: Redis, якщо доступний; інакше — пам'ять цього процесу (core/cluster.js)
		store: cluster.sessionStore(session),
		resave: false,
		saveUninitialized: false,
		cookie: {
			httpOnly: true,
			secure: process.env.NODE_ENV === "production",
			sameSite: "strict",
			maxAge: 10 * 60 * 1000,
		},
	})
);

// ─── НАЛАШТУВАННЯ ШАБЛОНІЗАТОРА ──────────────────────
app.set("view engine", "ejs");

// ═══════════════════════════════════════════════════════
// ІНІЦІАЛІЗАЦІЯ СИСТЕМИ МОДУЛІВ
// ВАЖЛИВО: Middleware реєструється СИНХРОННО, щоб hook() був доступний у шаблонах
// ═══════════════════════════════════════════════════════

// 1. Ініціалізуємо менеджер
moduleManager.init(app);

// 2. Реєструємо middleware для хуків ОДРАЗУ (щоб res.locals.hook існував завжди)
app.use(moduleManager.hooksMiddleware());

// 3. Сторінка й API керування модулями підключаються разом з іншими маршрутами (після i18n)

// 4. Асинхронно завантажуємо ТА АКТИВУЄМО всі модулі у фоні
//    Результат (кількість модулів) — для останнього рядка запуску
const modulesLoaded = (async () => {
	try {
		await moduleManager.loadAllModules(true); // true = авто-активація
		// Пакети країн обліку (L13): шаблони і хуки увімкнених модулів з accounting.json — у кожному процесі
		require("./controllers/accounting/packs").loadAll();
		return moduleManager.modules.size;
	} catch (error) {
		logging.error("[ModuleManager] Critical error during startup:", error);
		// Не вбиваємо процес, якщо модулі не завантажились, щоб система працювала
		return null;
	}
})();

// ═══════════════════════════════════════════════════════
// НАЛАШТУВАННЯ ІНТЕРНАЦІОНАЛІЗАЦІЇ ТА ЛОКАЛІЗАЦІЇ
// ═══════════════════════════════════════════════════════

app.use(i18n.init);
app.use(loadLanguages);

// ─── ГЛОБАЛЬНИЙ RATE LIMITING (захист від DoS, CWE-770/400) ─────
const { globalApiLimiter } = require("./middlewares/rate-limiters");
app.use(globalApiLimiter);

// ═══════════════════════════════════════════════════════
// НАЛАШТУВАННЯ ПРАВ ДОСТУПУ
// ═══════════════════════════════════════════════════════

app.use((req, res, next) => {
	res.locals.can = () => false;
	// Поточна адреса — для підсвічування пункту меню (views/partials/header.ejs)
	res.locals.currentPath = req.path;
	// Підрозділи пакетів країн у меню "Фінанси"
	res.locals.financeLinks = require("./controllers/accounting/packs").links();
	// Символ базової валюти системи — для сум у шаблонах (замість зашитого знака валюти)
	try {
		const cur = require("./controllers/orders/currency");
		res.locals.baseSymbol = cur.symbolOf(cur.BASE_CURRENCY);
	} catch {
		res.locals.baseSymbol = "";
	}
	next();
});

// ═══════════════════════════════════════════════════════
// ПІДКЛЮЧЕННЯ МАРШРУТІВ
// ═══════════════════════════════════════════════════════

// ─── РОЗСИЛКИ: публічні ендпоінти (відписка, трекінг) — БЕЗ авторизації ─
app.use("/", require("./routes/mailing/public"));

// ─── PWA: маніфест застосунку й офлайн-сторінка — БЕЗ авторизації ─
app.use("/", require("./routes/pwa/pwa"));

// ─── ЗАХИСНИЙ ВХІД (GATE_ENABLED): вхід, вихід, запрошення, корінь — до сторінки входу ─
//    Сторінки й API співробітників закриває authorization.isAuthenticated; публічне (API сайтів, вебхуки,
//    віджет чату, вітрина Telegram, розсилки) не зачіпається.
app.use(require("./middlewares/gate").entrance);

// ─── АВТОРИЗАЦІЯ (ПЕРШОЮ — до всіх захищених роутів!) ─
app.use("/", require("./routes/administrator/authorization/login/login"));

// ─── КОРІНЬ: редирект залежно від автентифікації ─────
const jwtRoot = require("jsonwebtoken");
const cfgRoot = require("./config/config").get("configJWT");

app.get("/", (req, res, next) => {
	const token = req.cookies?.access_token;
	if (!token) return res.redirect("/login/");
	try {
		jwtRoot.verify(token, cfgRoot.jwt.jwt_secret);
		return next();
	} catch {
		res.clearCookie("access_token");
		return res.redirect("/login/");
	}
});

// ─── ГОЛОВНА СТОРІНКА ────────────────────────────────
app.use("/", require("./routes/routes/routes"));
app.use("/", require("./routes/index/index"));

// ─── ЗАМОВЛЕННЯ ──────────────────────────────────────
// Раніше за /orders/:id/ — щоб /orders/packing/ і /orders/picklist/ не сприймались як ID замовлення
app.use("/", require("./routes/orders/packing"));
app.use("/", require("./routes/orders/orders"));

const { recoverOnStartup } = require("./controllers/orders/inboxProcessor");
const { recoverOutboxOnStartup } = require("./controllers/orders/outboxProcessor");
const { recoverCartInboxOnStartup } = require("./controllers/orders/cartInboxProcessor");

// ─── ПОКИНУТІ КОШИКИ ─────────────────────────────────
app.use("/", require("./routes/orders/abandoned-cart/abandoned-cart"));
app.use("/", require("./routes/orders/abandoned-cart/services/services"));
app.use("/", require("./routes/orders/abandoned-cart/report/report"));
app.use("/", require("./routes/orders/abandoned-cart/dispatch/dispatch"));
app.use("/", require("./routes/orders/abandoned-cart/recover-link/recover-link"));

// ─── АНАЛІТИКА ───────────────────────────────────────
app.use("/", require("./routes/analytics/index/analytics"));
app.use("/", require("./routes/analytics/dashboards/dashboards"));
app.use("/", require("./routes/reports/reports"));

// ─── КАТАЛОГ ────────────────────────────────────────
app.use("/", require("./routes/catalog/products/settings"));
app.use("/", require("./routes/catalog/products/images"));
app.use("/", require("./routes/catalog/products/languages"));
app.use("/", require("./routes/catalog/products/warehouses"));
app.use("/", require("./routes/catalog/products/stock"));
app.use("/", require("./routes/purchasing/purchasing"));
app.use("/", require("./routes/catalog/products/reservations"));
app.use("/", require("./routes/catalog/products/media"));
app.use("/", require("./routes/catalog/products/categories"));
app.use("/", require("./routes/catalog/products/attributes"));
app.use("/", require("./routes/catalog/products/options"));
app.use("/", require("./routes/catalog/products/variants"));
app.use("/", require("./routes/catalog/products/bundles"));
app.use("/", require("./routes/catalog/products/downloads"));
app.use("/", require("./routes/catalog/products/import"));
app.use("/", require("./routes/catalog/products/site-import"));
app.use("/", require("./routes/catalog/products/bulk"));
app.use("/", require("./routes/catalog/products/picker"));
app.use("/", require("./routes/catalog/products/download-links"));
app.use("/", require("./routes/catalog/products/history"));
app.use("/", require("./routes/catalog/products/seo"));
app.use("/", require("./routes/catalog/products/sync"));
app.use("/", require("./routes/catalog/products/customer-groups"));
app.use("/", require("./routes/catalog/products/units"));
app.use("/", require("./routes/catalog/products/reviews"));
app.use("/", require("./routes/orders/stock"));
// Документи замовлення: перегляд, видача з номером, PDF (controllers/documents)
app.use("/", require("./routes/orders/documents"));
// Додаткові поля замовлення (controllers/fields)
app.use("/", require("./routes/fields/fields"));
app.use("/", require("./routes/orders/fields"));
app.use("/", require("./routes/leads/fields"));
app.use("/", require("./routes/catalog/products/fields"));
app.use("/", require("./routes/orders/promo"));
app.use("/", require("./routes/catalog/products/alerts"));
app.use("/", require("./routes/catalog/products/quality"));
app.use("/", require("./routes/catalog/products/products"));

// ─── КОНТАКТ-ЦЕНТР ──────────────────────────────────
app.use("/", require("./routes/contact-center/contact-center"));
app.use("/", require("./routes/contact-center/channels/channels"));
app.use("/", require("./routes/contact-center/web-chat/web-chat"));
app.use("/", require("./routes/contact-center/webhooks/webhooks"));
app.use("/", require("./routes/contact-center/social/social"));
app.use("/", require("./routes/contact-center/comments"));

// ─── CRM МОДУЛІ ─────────────────────────────────────
// Права модуля лідів — до його маршрутів (інакше маршрути відповідають раніше, ніж спрацює перевірка)
app.use(require("./controllers/leads/access").guard);
app.use("/", require("./routes/leads/intake"));
app.use("/", require("./routes/leads/settings"));
app.use("/", require("./routes/leads/work"));
app.use("/", require("./routes/leads/leads"));
app.use("/", require("./routes/deals/deals"));
// Документи угоди: КП, рахунок, акт, договір (controllers/documents)
app.use("/", require("./routes/deals/documents"));
app.use("/", require("./routes/support/support"));
// Проєкти і задачі (controllers/projects)
app.use("/", require("./routes/projects/projects"));
app.use("/", require("./routes/common/dictionaries"));
app.use("/", require("./routes/users/roles"));
app.use("/", require("./routes/users/users"));
app.use("/", require("./routes/company/company"));
app.use("/", require("./routes/hr/hr"));
app.use("/", require("./routes/chat/chat"));

// ─── НАЛАШТУВАННЯ ТА ІНТЕГРАЦІЇ ─────────────────────
app.use("/", require("./routes/notifications/notifications"));
// Права модуля клієнтів — одна політика для всіх його роутів
app.use(require("./controllers/clients/access").guard);
app.use(require("./controllers/orders/access").guard);
app.use(require("./controllers/contact-center/access").guard);
app.use("/", require("./routes/common/saved-filters"));
app.use("/", require("./routes/common/search"));
app.use("/", require("./routes/common/client-errors"));
app.use("/", require("./routes/common/audit"));
app.use("/", require("./routes/common/trash"));
app.use("/", require("./routes/clients/import"));
app.use("/", require("./routes/clients/loyalty"));
app.use("/", require("./routes/clients/nps"));
app.use("/", require("./routes/clients/clients"));

// Налаштування
app.use("/", require("./routes/settings/integrations/integrations"));
app.use("/", require("./routes/settings/tokens/tokens"));
app.use("/", require("./routes/settings/system/system"));
app.use("/", require("./routes/settings/automations/automations"));
app.use("/", require("./routes/contact-center/settings"));
app.use("/", require("./routes/settings/api/api"));
app.use("/", require("./routes/settings/documents/documents"));
app.use("/", require("./routes/settings/organizations"));
app.use("/", require("./routes/settings/rates"));
app.use("/", require("./routes/finance/money"));
app.use("/", require("./routes/finance/contracts"));
app.use("/", require("./routes/finance/settlements"));
app.use("/", require("./routes/finance/bank"));
app.use("/", require("./routes/finance/edo"));
app.use("/", require("./routes/finance/payments"));
app.use("/", require("./routes/finance/imprest"));
app.use("/", require("./routes/finance/calendar"));
app.use("/", require("./routes/finance/budgets"));
app.use("/", require("./routes/finance/pl"));
app.use("/", require("./routes/finance/fiscal"));
app.use("/", require("./routes/accounting/params"));
app.use("/", require("./routes/accounting/regulatory"));
app.use("/", require("./routes/accounting/desk"));
app.use("/", require("./routes/accounting/integrity"));
app.use("/", require("./routes/accounting/start"));
app.use("/", require("./routes/accounting/import"));
app.use("/", require("./routes/accounting/charts"));
app.use("/", require("./routes/accounting/item-groups"));
app.use("/", require("./routes/accounting/costs"));
app.use("/", require("./routes/accounting/periods"));
app.use("/", require("./routes/accounting/journal"));
app.use("/", require("./routes/accounting/rules"));
app.use("/", require("./routes/accounting/reports"));
app.use("/", require("./routes/accounting/taxes"));
app.use("/", require("./routes/accounting/tax-calendar"));
app.use("/", require("./routes/accounting/inventory"));
app.use("/", require("./routes/accounting/policies"));
app.use("/", require("./routes/accounting/assets"));
app.use("/", require("./routes/accounting/closing"));
app.use("/", require("./routes/accounting/statements"));
app.use("/", require("./routes/accounting/packs"));
app.use("/", require("./routes/approvals"));
app.use("/", require("./routes/settings/fields/fields"));
// Публічний REST API v1 (ключі API, OpenAPI: /api/v1/openapi.json)
app.use("/", require("./routes/api/v1"));
app.use("/", require("./routes/settings/integrations/sync-trigger"));
app.use("/", require("./routes/settings/integrations/site-import"));

// ─── РОЗСИЛКИ ───────────────────────────────────────
app.use("/", require("./routes/mailing/mailing"));
app.use("/", require("./routes/modules/modules"));

// ─── МАРШРУТИ МОДУЛІВ (після всіх маршрутів ядра, до 404) ─
app.use(moduleManager.router);

// ═══════════════════════════════════════════════════════
// ОБРОБКА ПОМИЛОК
// ═══════════════════════════════════════════════════════

app.use((err, req, res, next) => {
	const status = Number(err.status || err.statusCode) || 500;
	// 4xx (невірний JSON, завеликий запит) — попередження; 5xx — помилка з повним стеком і контекстом запиту
	if (status >= 500) logging.error({ module: "http", err, status }, err.message || "Internal server error");
	else logging.warn({ module: "http", status, code: err.code || err.type }, err.message);
	if (res.headersSent) return next(err);

	if (req.xhr || (req.headers.accept || "").indexOf("json") > -1) {
		return res.status(status).json({ status: "error", message: status >= 500 ? "Internal server error" : err.message, request_id: req.id });
	}

	res.status(status);
	res.render(
		"pages/error/404",
		{
			message: status >= 500 ? "Internal server error" : err.message,
			error: process.env.NODE_ENV === "development" ? err : { status },
			request_id: req.id,
		},
		(renderErr, html) => {
			if (renderErr) {
				logging.error({ module: "http", err: renderErr }, "error page render failed");
				return res.status(status).send("Internal Server Error");
			}
			res.send(html);
		}
	);
});

app.use((req, res) => {
	if (req.xhr || (req.headers.accept || "").indexOf("json") > -1) {
		return res.status(404).json({ status: "error", message: "Not found" });
	}
	res.status(404).render("pages/error/404", { message: req.__("common.error.s404"), error: { status: 404 } }, (renderErr, html) => {
		if (renderErr) return res.status(404).send("Not Found");
		res.send(html);
	});
});

// ═══════════════════════════════════════════════════════
// НАЛАШТУВАННЯ CRON-ЗАДАЧ ТА АВТОМАТИЗАЦІЇ
// ═══════════════════════════════════════════════════════

const { rebuild, verify } = require("./cron/analytics/rebuildStats");
const { tick: calendarReminderTick, cleanup: calendarReminderCleanup } = require("./cron/notifications/calendar-reminder-cron");

// ═══════════════════════════════════════════════════════
// ЗАПУСК СЕРВЕРА
// ═══════════════════════════════════════════════════════

server.listen(configServer.port, () => {
	// Останній рядок у консолі: "Система запущена і працює" — після HTTP і модулів
	modulesLoaded.then((modules) => require("./ensure-env").started({ port: configServer.port, modules }));

	// ─── ВІДНОВЛЕННЯ ЧЕРГ І ВОРКЕРИ — лише на ведучому (у кількох процесах — в одному) ─────
	cluster.onLeader(() => {
		recoverOnStartup();
		// Сповіщення про замовлення: перевірка "не взяли в роботу за N хв"
		require("./controllers/orders/notify").start();
		require("./controllers/clients/import")
			.recoverOnStartup()
			.catch((e) => logging.error("[clients-import recover]", e));
		require("./controllers/leads/import")
			.recoverOnStartup()
			.catch((e) => logging.error("[leads-import recover]", e));
		recoverOutboxOnStartup();
		recoverCartInboxOnStartup();

		// ─── РОЗСИЛКИ: воркер черги (MySQL, без Redis) ─────
		if (process.env.MAILING_WORKER !== "0") {
			require("./controllers/mailing/queue").start();
		}
	});

	// ─── АВТОМАТИЗАЦІЯ АНАЛІТИКИ ─────────────────────
	let isAnalyticsRunning = false;

	const runAnalytics = (days, label) => {
		if (isAnalyticsRunning) {
			return logging.info(`[analytics] ${label}: skipped, still running`);
		}

		isAnalyticsRunning = true;
		const startTime = Date.now();

		rebuild(days)
			.then(() => {
				const duration = Math.round((Date.now() - startTime) / 1000);
				logging.info(`[analytics] ${label}: done in ${duration}s`);
				// Кеш сторінок аналітики — після свіжих агрегатів: щодня повністю, щогодини — короткі періоди
				if (label === "daily") analyticsCache.warm("full");
				else if (label === "hourly") analyticsCache.warm("hourly");
			})
			.catch((err) => {
				logging.error(`[analytics] ${label}:`, err);
			})
			.finally(() => {
				isAnalyticsRunning = false;
			});
	};

	cluster.onLeader(() => setTimeout(() => runAnalytics(7, "startup"), 10000));
	// Кеш аналітики: готові дані з бази одразу після запуску (немає — прогрів у фоні)
	const analyticsCache = require("./controllers/analytics/cache");
	setTimeout(() => analyticsCache.load(), 15000);
	// Інші процеси (не ведучий) не прогрівають кеш самі — щогодини беруть свіжі дані, які порахував ведучий
	require("node-cron").schedule("25 * * * *", () => cluster.isLeader() || analyticsCache.load(), { timezone: BUSINESS_TZ });
	cluster.onLeader(() => {
		// Звіти: обробник черги (незавершені після перезапуску — знову в черзі)
		require("./controllers/reports/jobs").start();
		// Масове редагування товарів: обробник черги (зупинені після перезапуску — продовжуються з місця зупинки)
		require("./controllers/catalog/products/bulk-jobs").start();
		// Вихідні вебхуки лідів: черга доставки (повтори з паузами)
		require("./controllers/leads/webhooks").start();
		require("./controllers/leads/sla").start(); // SLA першої відповіді і перевірка дублікатів
		// Контакт-центр: SLA (попередження, порушення), перепризначення без відповіді
		require("./controllers/contact-center/desk").start();
		// Публічний API: доставка вихідних вебхуків
		require("./controllers/api/webhooks").start();
		// Автоматизації: продовження відкладених гілок (паузи)
		require("./controllers/automation/engine").start();
	});
	// Дашборди: розсилка за розкладом (година / день тижня перевіряються всередині, раз на день)
	cluster.schedule("*/5 * * * *", () => require("./controllers/analytics/dashboards").sendDue().catch((e) => logging.error("[dashboards mail]", e)), { timezone: BUSINESS_TZ });
	// Збережені звіти: розсилка за розкладом
	cluster.schedule("*/5 * * * *", () => require("./controllers/reports/presets").runDue().catch((e) => logging.error("[reports schedule]", e)), { timezone: BUSINESS_TZ });
	// Повний журнал змін: тригери за поточною схемою (на старті ведучого), ланцюжок хешів щохвилини, строк зберігання раз на добу
	cluster.onLeader(() => setTimeout(() => require("./controllers/common/trail").ensureTriggers(), 5000));
	// Організації: право в меню і основна організація для документів
	cluster.onLeader(() => require("./controllers/organizations/organizations").ready().catch((e) => require("./logging/logging").error(e)));
	// Курси валют на дату: типи з автоматичним джерелом — щогодини (запис дня перезаписується до кінця дня)
	cluster.onLeader(() => require("./controllers/finance/rates").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.schedule("23 * * * *", () => require("./controllers/finance/rates").refreshAll().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Гроші: права й статті; страховка синхронізації оплат замовлень → операції (кожні 10 хв за останні 30 хв, щоночі — за добу)
	cluster.onLeader(() => require("./controllers/finance/money").bootstrap().catch((e) => require("./logging/logging").error(e)));
	cluster.schedule("*/10 * * * *", () => require("./controllers/finance/money").reconcile({ sinceMinutes: 30 }).catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("17 4 * * *", () => require("./controllers/finance/money").reconcile({ sinceMinutes: 1500 }).catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Договори: право; щодня — автопродовження, закриття прострочених, нагадування про закінчення й графік
	cluster.onLeader(() => require("./controllers/purchasing/common").ready().catch((e) => require("./logging/logging").error(e)));
	// Після календаря й закупівель: права беруться з платіжного календаря, план старого бюджету переноситься один раз
	// Права на дії (після сторінок розділів: групи отримують дії за наявними правами), обмеження за касами й складами, типи подій безпеки
	cluster.onLeader(() => require("./controllers/authorization/access-scope").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/authorization/actions").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/security/log").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/finance/budgets").ready().catch((e) => require("./logging/logging").error(e)));
	// Закупівлі: заявки, за якими все отримано й оплачено, закриваються
	cluster.schedule("*/30 * * * *", () => require("./controllers/purchasing/bills").settle().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.onLeader(() => require("./controllers/fields/fields").ensureSchema().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/finance/contracts").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.schedule("43 8 * * *", () => require("./controllers/finance/contracts").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("17 9 * * *", () => require("./controllers/organizations/organizations").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Взаєморозрахунки: право, перша побудова; надходження постачальників — кожні 10 хв; нагадування про прострочені борги — щодня
	cluster.onLeader(() => require("./controllers/finance/bank").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/finance/payments").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/approvals/approvals").ready().catch((e) => require("./logging/logging").error(e)));
	// Підзвітні кошти: право; щодня — нагадування про прострочені авансові звіти
	cluster.onLeader(() => require("./controllers/finance/imprest").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/posting").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/tax").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/item-groups").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/inventory").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/assets").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/closing").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/statements").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/packs").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/reports").ready().catch((e) => require("./logging/logging").error(e)));
	// Запаси в обліку (L8): переоцінка товарів з черги — до проведень, щоб документи брали свіжу собівартість
	cluster.schedule("* * * * *", () => require("./controllers/accounting/inventory").processQueue(100).catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("* * * * *", () => require("./controllers/accounting/posting").processQueue(200).catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.onLeader(() => require("./controllers/accounting/journal").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/periods").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/charts").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/params").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/finance/bank-api").ready().catch((e) => require("./logging/logging").error(e)));
	// Щохвилини — банки через API: рахунки, яким час завантажити виписку
	cluster.schedule("* * * * *", () => require("./controllers/finance/bank-api").tick().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.onLeader(() => require("./controllers/documents/edo").ready().catch((e) => require("./logging/logging").error(e)));
	// Щохвилини — електронний документообіг: стани надісланих, нові вхідні
	cluster.schedule("* * * * *", () => require("./controllers/documents/edo").tick().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.onLeader(() => require("./controllers/finance/fiscal").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/finance/pl").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/finance/calendar").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.schedule("23 8 * * *", () => require("./controllers/finance/calendar").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("13 9 * * *", () => require("./controllers/finance/cash").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Ремонти й ТО основних засобів: нагадування відповідальним
	cluster.schedule("17 9 * * *", () => require("./controllers/accounting/asset-care").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Податковий календар: строки, сплата, нагадування
	cluster.onLeader(() => require("./controllers/accounting/regulatory").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/opening").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/import").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.onLeader(() => require("./controllers/accounting/start").ready().catch((e) => require("./logging/logging").error(e)));
	// Контроль цілісності обліку: таблиця; щоночі — перевірка всіх книг і сповіщення про нові помилки
	cluster.onLeader(() => require("./controllers/accounting/integrity").ready().catch((e) => require("./logging/logging").error(e)));
	cluster.schedule("37 3 * * *", () => require("./controllers/accounting/integrity").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("27 8 * * *", () => require("./controllers/accounting/regulatory").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("43 8 * * *", () => require("./controllers/accounting/tax-calendar").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("7 9 * * *", () => require("./controllers/approvals/approvals").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("37 10 * * *", () => require("./controllers/finance/imprest").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.onLeader(() => require("./controllers/finance/settlements").bootstrap().catch((e) => require("./logging/logging").error(e)));
	cluster.schedule("*/10 * * * *", () => require("./controllers/finance/settlements").reconcile({ sinceMinutes: 30 }).catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("51 9 * * *", () => require("./controllers/finance/settlements").daily().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("* * * * *", () => require("./controllers/common/trail").chain().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Щотижневий звіт керівникам проєктів — понеділок зранку
	// Дублікати: пошук пар клієнтів щодня, автозлиття клієнтів і лідів кожні 15 хвилин (controllers/common/dedupe.js)
	cluster.schedule("53 3 * * *", () => require("./controllers/common/dedupe").run({ scan: true }).catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("*/15 * * * *", () => require("./controllers/common/dedupe").run({ scan: false }).catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// План продажів: сповіщення про виконаний план (controllers/analytics/plans.js)
	cluster.schedule("37 9,13,18 * * *", () => require("./controllers/analytics/plans").achievements().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Автоматичні замовлення постачальникам (controllers/catalog/products/auto-reorder.js)
	cluster.schedule("27 7 * * *", () => require("./controllers/catalog/products/auto-reorder").run().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Угоди без руху: позначка й сповіщення (controllers/deals/rotting.js)
	cluster.schedule("11 * * * *", () => require("./controllers/deals/rotting").run().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Повторювані угоди: продовження (controllers/deals/recurring.js)
	cluster.schedule("7 6 * * *", () => require("./controllers/deals/recurring").run().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("13 8 * * 1", () => require("./controllers/projects/reports").weekly().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("41 3 * * *", () => require("./controllers/common/trail").prune().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Перевірка цілісності: файли системи проти integrity.json і схема бази проти database.sql (раз на день, лише ведучий)
	cluster.schedule("17 4 * * *", () => require("./controllers/common/integrity").run({ source: "schedule" }).catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Квоти: денні лічильники API-ключів, вебхуків та інтеграцій старші 90 днів
	cluster.schedule("23 4 * * *", () => require("./controllers/common/quotas").prune().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Опитування NPS: розсилка тих, чий час настав (email; Telegram-магазин питає сам)
	// Журнал черги масових дій: завершені старші 30 днів
	cluster.schedule("35 3 * * *", () => require("./controllers/common/jobs").prune(30).catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Передача конверсій у Meta / Google (Аналітика → Конверсії)
	cluster.schedule("*/5 * * * *", () => require("./controllers/analytics/conversions").tick().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	cluster.schedule("*/10 * * * *", () => require("./controllers/clients/nps").tick().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Оповіщення моніторингу: щохвилини, лише ведучий (MONITOR_ENABLED=false — вимкнути)
	if (String(process.env.MONITOR_ENABLED || "true").toLowerCase() !== "false")
		cluster.schedule("* * * * *", () => require("./controllers/common/monitoring").tick().catch((e) => require("./logging/logging").error(e)), { timezone: BUSINESS_TZ });
	// Публічний API: журнал запитів і доставок вебхуків старші за 30 днів
	cluster.schedule("50 3 * * *", () => require("./controllers/api/keys").prune(30).catch((e) => logging.error("[api prune]", e)), { timezone: BUSINESS_TZ });
	// Журнал автоматизацій: завершені запуски старші за 90 днів
	cluster.schedule("45 3 * * *", () => require("./controllers/automation/engine").prune(90).catch((e) => logging.error("[automation prune]", e)), { timezone: BUSINESS_TZ });

	cluster.schedule("5 * * * *", () => runAnalytics(7, "hourly"), {
		timezone: BUSINESS_TZ,
	});

	cluster.schedule("20 3 * * *", () => runAnalytics(45, "daily"), {
		timezone: BUSINESS_TZ,
	});

	// ─── НАГАДУВАННЯ КАЛЕНДАРЯ ───────────────────────
	let isReminderRunning = false;

	cluster.schedule(
		"* * * * *",
		async () => {
			if (isReminderRunning) {
				return logging.info("[calendar-reminder] skipped, still running");
			}

			isReminderRunning = true;
			try {
				await calendarReminderTick();
			} catch (err) {
				logging.error("[calendar-reminder]", err);
			} finally {
				isReminderRunning = false;
			}
		},
		{
			timezone: BUSINESS_TZ,
		}
	);

	// Щохвилини — черга публікацій у соцмережі (заплановані, повтори, обробка відео Instagram)
	cluster.schedule("* * * * *", () => require("./controllers/contact-center/social/publisher").run(), { timezone: BUSINESS_TZ });
	// Щохвилини — вкладення повідомлень, які не вдалося завантажити одразу
	cluster.schedule("* * * * *", () => require("./controllers/contact-center/files").processQueue(20), { timezone: BUSINESS_TZ });
	// Кожні 30 хвилин — коментарі Instagram і Facebook (підстраховка до вебхуків)
	cluster.schedule("7,37 * * * *", () => require("./controllers/contact-center/comments").syncTick(), { timezone: BUSINESS_TZ });
	// Кожні 15 хвилин — статистика опублікованих постів (Instagram, Facebook)
	cluster.schedule("*/15 * * * *", () => require("./controllers/contact-center/social/stats").tick(), { timezone: BUSINESS_TZ });

	// Кожні 5 хвилин — автозадачі (лід без реакції, повторна покупка, втрачений клієнт)
	cluster.schedule(
		"*/5 * * * *",
		() =>
			require("./controllers/automation/autotasks")
				.tick()
				.then((r) => {
					if (r && Object.values(r).some((n) => n > 0)) logging.info("[autotasks]", r);
				})
				.catch((e) => logging.error("[autotasks]", e)),
		{
			timezone: BUSINESS_TZ,
		}
	);

	// Щодня о 04:40 — прибирання журналів прийому лідів і вебхуків лідів
	cluster.schedule(
		"40 4 * * *",
		async () => {
			try {
				const a = await require("./controllers/leads/intake").pruneLog();
				const b = await require("./controllers/leads/webhooks").pruneLog();
				if (a || b) logging.info("[leads logs] deleted rows:", a + b);
			} catch (e) {
				logging.error("[leads logs]", e);
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// Щодня о 04:35 — прибирання журналу токенів інтеграцій
	cluster.schedule(
		"35 4 * * *",
		() =>
			require("./controllers/orders/tokenAuth")
				.pruneLog()
				.then((n) => n && logging.info("[tokens log] deleted rows:", n))
				.catch((e) => logging.error("[tokens log]", e)),
		{
			timezone: BUSINESS_TZ,
		}
	);

	// Щодня о 04:20 — остаточне прибирання кошика (старше 30 днів)
	cluster.schedule(
		"20 4 * * *",
		() =>
			require("./controllers/common/trash")
				.purgeOld()
				.then((r) => logging.info("[trash purge]", r))
				.catch((e) => logging.error("[trash purge]", e)),
		{
			timezone: BUSINESS_TZ,
		}
	);

	// Щодня о 03:40 — RFM-сегменти клієнтів і стадія "Втрачений"
	cluster.schedule(
		"40 3 * * *",
		() =>
			require("./controllers/clients/rfm")
				.nightly()
				.then((r) => logging.info("[clients-rfm]", r))
				.catch((e) => logging.error("[clients-rfm]", e)),
		{
			timezone: BUSINESS_TZ,
		}
	);

	// ─── ЗНЯТТЯ ПРОСТРОЧЕНИХ РЕЗЕРВІВ ТОВАРІВ ────────
	let isReservationsRunning = false;
	cluster.schedule(
		"* * * * *",
		async () => {
			if (isReservationsRunning) return;
			isReservationsRunning = true;
			try {
				const n = await require("./controllers/catalog/products/reservations").expireDue();
				if (n) logging.info(`[reservations] released expired reservations: ${n}`);
			} catch (err) {
				logging.error("[reservations]", err);
			} finally {
				isReservationsRunning = false;
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// ─── КУРСИ ВАЛЮТ ВІД МОДУЛІВ КУРСІВ (щогодини; без модулів — нічого не робить) ───
	cluster.schedule(
		"7 * * * *",
		() =>
			require("./controllers/catalog/products/pricing")
				.runProviders()
				.then((r) => Object.keys(r).length && logging.info("[currency]", JSON.stringify(r).slice(0, 500)))
				.catch((e) => logging.error("[currency]", e)),
		{ timezone: BUSINESS_TZ }
	);

	// ─── АВТООБМІН ЗА ЗМІНАМИ З САЙТАМИ НОВОГО МОДУЛЯ (щохвилини) ───
	let isAutoSyncRunning = false;
	cluster.schedule(
		"* * * * *",
		async () => {
			if (isAutoSyncRunning) return;
			isAutoSyncRunning = true;
			try {
				const r = await require("./routes/settings/integrations/sync-trigger").autoTick();
				if (r.full || r.partial) logging.info("[sync-auto]", r);
			} catch (err) {
				logging.error("[sync-auto]", err);
			} finally {
				isAutoSyncRunning = false;
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// ─── ПОКИНУТІ КОШИКИ НА САЙТАХ PRESTASHOP (кожні 10 хвилин) ───
	cluster.schedule(
		"3-59/10 * * * *",
		() =>
			require("./controllers/orders/cartsPull")
				.tick()
				.then((r) => r.length && logging.info("[carts-pull]", JSON.stringify(r).slice(0, 500)))
				.catch((e) => logging.error("[carts-pull]", e)),
		{ timezone: BUSINESS_TZ }
	);

	// ─── НІЧНА ПЕРЕВІРКА РОЗБІЖНОСТЕЙ І ПОВНИЙ ОБМІН (03:40) ───
	cluster.schedule(
		"40 3 * * *",
		() =>
			require("./routes/settings/integrations/sync-trigger")
				.nightly()
				.then((r) => r.length && logging.info("[sync-nightly]", r))
				.catch((e) => logging.error("[sync-nightly]", e)),
		{ timezone: BUSINESS_TZ }
	);

	// ─── ПОВТОР ТОВАРІВ, ЯКІ САЙТ НЕ ПРИЙНЯВ (кожні 5 хвилин) ───
	cluster.schedule(
		"*/5 * * * *",
		() =>
			require("./routes/settings/integrations/sync-trigger")
				.retryTick()
				.then((n) => n && logging.info(`[sync-retry] retried on sites: ${n}`))
				.catch((e) => logging.error("[sync-retry]", e)),
		{ timezone: BUSINESS_TZ }
	);

	// ─── ІМПОРТ ІЗ САЙТІВ ЗА РОЗКЛАДОМ (щохвилини перевіряємо, кому настав час) ───
	let isSiteImportScheduleRunning = false;
	cluster.schedule(
		"* * * * *",
		async () => {
			if (isSiteImportScheduleRunning) return;
			isSiteImportScheduleRunning = true;
			try {
				const r = await require("./controllers/catalog/products/site-import").scheduleTick();
				if (r.length) logging.info("[site-import-schedule]", JSON.stringify(r));
			} catch (err) {
				logging.error("[site-import-schedule]", err);
			} finally {
				isSiteImportScheduleRunning = false;
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// ─── ПУБЛІКАЦІЯ НА САЙТИ ЗА РОЗКЛАДОМ (щохвилини) ───
	let isPublishScheduleRunning = false;
	cluster.schedule(
		"* * * * *",
		async () => {
			if (isPublishScheduleRunning) return;
			isPublishScheduleRunning = true;
			try {
				const r = await require("./controllers/catalog/products/sync-products").runSchedule();
				if (r.published || r.blocked || r.withdrawn) logging.info("[publish-schedule]", r);
			} catch (err) {
				logging.error("[publish-schedule]", err);
			} finally {
				isPublishScheduleRunning = false;
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// ─── СИНХРОНІЗАЦІЯ ТОВАРІВ З МАГАЗИНАМИ (кожні 5 хвилин) ───
	let isProductSyncRunning = false;
	cluster.schedule(
		"*/5 * * * *",
		async () => {
			if (isProductSyncRunning) return;
			isProductSyncRunning = true;
			try {
				await require("./controllers/catalog/products/sync").pushAll();
			} catch (err) {
				logging.error("[sync]", err);
			} finally {
				isProductSyncRunning = false;
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// ─── ЯКІСТЬ КАТАЛОГУ: ПОВНИЙ ПЕРЕРАХУНОК (щоночі 02:50) ───
	cluster.schedule(
		"50 2 * * *",
		async () => {
			try {
				const r = await require("./controllers/catalog/products/quality").recalcAll();
				if (r && r.total) logging.info(`[quality] recalculated ${r.total} products`);
			} catch (err) {
				logging.error("[quality]", err);
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// ─── СПОВІЩЕННЯ КАТАЛОГУ (кожні 10 хвилин) ───
	cluster.schedule(
		"3-59/10 * * * *",
		async () => {
			try {
				await require("./controllers/catalog/products/alerts").runAll();
			} catch (err) {
				logging.error("[catalog-alerts]", err);
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// ─── СКЛАД ЗАМОВЛЕНЬ: ПОВТОР ПІСЛЯ НЕСТАЧІ (кожні 15 хвилин) ───
	cluster.schedule(
		"*/15 * * * *",
		async () => {
			try {
				await require("./controllers/catalog/products/order-stock").retryPending();
			} catch (err) {
				logging.error("[order-stock retry]", err);
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// ─── ОБМІН ВІДГУКАМИ З МАГАЗИНАМИ (кожні 10 хвилин) ───
	cluster.schedule(
		"*/10 * * * *",
		async () => {
			try {
				await require("./controllers/catalog/products/reviews").syncAll();
			} catch (err) {
				logging.error("[reviews-sync]", err);
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// ─── ЗАПЛАНОВАНІ ЦІНИ (щохвилини) ───
	cluster.schedule(
		"* * * * *",
		async () => {
			try {
				const r = await require("./controllers/catalog/products/pricing").runDue();
				if (r && (r.applied || r.reverted || r.failed)) logging.info(`[price-schedule] applied ${r.applied}, reverted ${r.reverted}, failed ${r.failed}`);
			} catch (err) {
				logging.error("[price-schedule]", err);
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// ─── ОЧИЩЕННЯ НЕВИКОРИСТАНИХ ЗОБРАЖЕНЬ КАТАЛОГУ (щоночі 03:40) ───
	cluster.schedule(
		"40 3 * * *",
		async () => {
			try {
				const r = await require("./controllers/catalog/products/images-maintenance").cleanupAll({ dryRun: false, minAgeHours: 24 });
				if (r) logging.info(`[images] cleanup: deleted ${r.deleted}, freed ${r.freed_bytes} B, errors ${r.errors}`);
			} catch (err) {
				logging.error("[images] cleanup", err);
			}
		},
		{ timezone: BUSINESS_TZ }
	);

	// Щодня о 04:30 — продовження long-lived IG-токенів (нова схема).
	cluster.schedule(
		"30 4 * * *",
		() =>
			require("./controllers/contact-center/instagram-refresh")
				.refreshTokens()
				.catch((e) => logging.error("[ig-refresh]", e)),
		{
			timezone: BUSINESS_TZ,
		}
	);

	cluster.schedule(
		"10 4 * * *",
		async () => {
			try {
				await calendarReminderCleanup();
				logging.info("[calendar-reminder] queue cleanup done");
			} catch (err) {
				logging.error("[calendar-reminder cleanup]", err);
			}
		},
		{
			timezone: BUSINESS_TZ,
		}
	);

	// Вибори ведучого: перша спроба одразу, далі кожні 15 с; ведучий запускає задачі onLeader і cron
	cluster.start().catch((e) => logging.error("[cluster]", e));
});