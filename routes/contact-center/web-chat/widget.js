// public/widget.js — LOADER (iframe-версія) v12
(function (window, document) {
	console.log("Growth contour system");

	// ─────────────────────────────────────────────────────────────
	// 1. Читання параметрів скрипта та базові константи
	// ─────────────────────────────────────────────────────────────
	const scriptTag = document.currentScript;
	const SITE_ID = scriptTag && scriptTag.getAttribute("data-site-id");
	const SERVER_URL = new URL(scriptTag.src).origin;
	const APP_ORIGIN = SERVER_URL;

	if (!SITE_ID) {
		console.warn("[LiveChat] no data-site-id");
		return;
	}

	let PRODUCT_CARD = false;
	let BRAND_COLOR = "#007fff";
	let EXTRA_BUTTONS_ENABLED = true;
	let EXTRA_BUTTONS = [];
	// Кнопки віджета (appearance.launcher). Без налаштувань — як було: дві кнопки, іконка чату, без пульсації.
	let LAUNCHER = { mode: "two", chatPosition: "first", chatIcon: "chat", oneIcon: "chat", pulse: "off", pulseStrength: "normal", rememberDays: 7, pulseUnread: true, pulseEvery: 12, pulseWaves: 2, rotate: false, rotateEvery: 3, radius: "square", size: "m", offsetX: 16, offsetY: 16 };
	let POSITION = "right";
	let CHAT_LABEL = "Chat";

	// Іконки — лише з набору (той самий, що в редакторі віджета); сервер передає ключ, не розмітку
	const ICONS = {
		chat: '<path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/>',
		chat2: '<path d="M12 2C6.5 2 2 5.9 2 10.7c0 2.7 1.4 5.1 3.7 6.7v3.6l3.4-1.9c.9.2 1.9.4 2.9.4 5.5 0 10-3.9 10-8.8S17.5 2 12 2z"/>',
		plus: '<path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/>',
		phone: '<path d="M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.7 21 3 13.3 3 3.9 3 3.4 3.4 3 4 3h3.5c.6 0 1 .4 1 1 0 1.2.2 2.4.6 3.6.1.4 0 .7-.2 1l-2.3 2.2z"/>',
		telegram: '<path d="M9.8 15.6 9.6 19c.4 0 .6-.2.8-.4l1.9-1.8 3.9 2.9c.7.4 1.2.2 1.4-.7l2.6-12c.2-1-.3-1.5-1-1.2L3.5 10.2c-1 .4-1 .9-.2 1.2l4.2 1.3L17 6.6c.5-.3.9-.1.6.2l-7.8 8.8z"/>',
		email: '<path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4-8 5-8-5V6l8 5 8-5v2z"/>',
		instagram: '<path d="M7 2h10a5 5 0 0 1 5 5v10a5 5 0 0 1-5 5H7a5 5 0 0 1-5-5V7a5 5 0 0 1 5-5zm5 5a5 5 0 1 0 0 10 5 5 0 0 0 0-10zm0 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6zm5-3.5a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4z"/>',
		cart: '<path d="M7 18c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm10 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zM7.2 14h9.5c.8 0 1.4-.4 1.7-1.1l3.6-6.6-1.7-1-3.6 6.7H8.5L4.3 2H1v2h2l3.6 7.6-1.4 2.5c-.7 1.3.2 2.9 1.7 2.9h12v-2H7.2z"/>',
		question: '<path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-2h2v2zm1.9-6.7-.9.9c-.7.7-1 1.2-1 2.3h-2v-.5c0-.8.3-1.6 1-2.3l1.2-1.2c.3-.3.5-.8.5-1.3 0-1.1-.9-2-2-2s-2 .9-2 2H8c0-2.2 1.8-4 4-4s4 1.8 4 4c0 .9-.4 1.7-1.1 2.4z"/>',
		heart: '<path d="M12 21s-7.5-4.9-10-9.3C.4 8.6 1.8 5 5 5c1.9 0 3.2 1 4 2 .8-1 2.1-2 4-2 3.2 0 4.6 3.6 3 6.7C19.5 16.1 12 21 12 21z"/>',
		location: '<path d="M12 2C8.1 2 5 5.1 5 9c0 5.2 7 13 7 13s7-7.8 7-13c0-3.9-3.1-7-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"/>',
	};
	const iconSvg = (key, cls) => '<svg' + (cls ? ' class="' + cls + '"' : "") + ' viewBox="0 0 24 24">' + (ICONS[key] || ICONS.chat) + "</svg>";
	const pick = (v, list, def) => (list.indexOf(v) >= 0 ? v : def);
	// Кадри пульсації: waves хвиль по 1,1 с на початку циклу every секунд, решта циклу — тиша
	function pulseFrames(every, waves) {
		const w = (1.1 / every) * 100;
		let out = "";
		for (let i = 0; i < waves; i++) {
			const a = +(i * w).toFixed(3);
			const b = +((i + 1) * w).toFixed(3);
			out += (i ? a + 0.01 : 0) + "% { box-shadow: 0 0 0 0 var(--lc-pc); } " + b + "% { box-shadow: 0 0 0 var(--lc-pr) transparent; } ";
		}
		return out + "100% { box-shadow: 0 0 0 var(--lc-pr) transparent; }";
	}

	// ─────────────────────────────────────────────────────────────
	// 2. Запит конфігу з сервера → ініціалізація віджета
	// ─────────────────────────────────────────────────────────────
	fetch(SERVER_URL + "/chat/config?siteId=" + encodeURIComponent(SITE_ID), { method: "GET", credentials: "omit" })
		.then((r) => r.json())
		.then((cfg) => {
			if (cfg && cfg.allowed) {
				PRODUCT_CARD = !!cfg.productCard;
				if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(cfg.brandColor || "")) BRAND_COLOR = cfg.brandColor;

				// extraButtons: читаємо і з кореня, і з appearance.* — на випадок різних форматів відповіді
				const eb = cfg.extraButtons || (cfg.appearance && cfg.appearance.extraButtons) || {};
				EXTRA_BUTTONS_ENABLED = eb.enabled !== false; // відсутність → true (дефолт збережено)
				const items = Array.isArray(eb.items) ? eb.items : [];
				// Нормалізуємо до формату, який очікує initLoader: { label, href, bg, svg }
				EXTRA_BUTTONS = items.map((it) => ({
					label: it.label || "",
					href: it.link || it.href || "",
					bg: it.bg || BRAND_COLOR,
					svg: it.svg || "",
					icon: typeof it.icon === "string" && !it.custom ? it.icon : "",
				}));

				// Кнопки віджета: кожне значення перевіряється — невідоме → як було
				const lc = (cfg.launcher && typeof cfg.launcher === "object" && cfg.launcher) || {};
				const keys = Object.keys(ICONS);
				LAUNCHER = {
					mode: pick(lc.mode, ["two", "one"], "two"),
					chatPosition: pick(lc.chatPosition, ["first", "last"], "first"),
					chatIcon: pick(lc.chatIcon, keys, "chat"),
					oneIcon: pick(lc.oneIcon, keys.concat("rotate"), "chat"),
					pulse: pick(lc.pulse, ["off", "chat", "mfb", "alternate"], "off"),
					pulseStrength: pick(lc.pulseStrength, ["soft", "normal"], "normal"),
					rememberDays: Math.max(0, Math.min(30, parseInt(lc.rememberDays, 10) || 0)),
					pulseUnread: lc.pulseUnread !== false,
					pulseEvery: pick(Number(lc.pulseEvery), [5, 8, 12, 20, 30, 60], 12),
					pulseWaves: pick(Number(lc.pulseWaves), [1, 2, 3], 2),
					// "rotate" як іконка одиночної кнопки (попередній формат) = чергування іконок
					rotate: lc.rotate === true || lc.oneIcon === "rotate",
					rotateEvery: pick(Number(lc.rotateEvery), [2, 3, 5, 8], 3),
					radius: pick(lc.radius, ["square", "small", "medium", "round"], "square"),
					size: pick(lc.size, ["s", "m", "l"], "m"),
					offsetX: Math.max(0, Math.min(200, parseInt(lc.offsetX, 10) >= 0 ? parseInt(lc.offsetX, 10) : 16)),
					offsetY: Math.max(0, Math.min(200, parseInt(lc.offsetY, 10) >= 0 ? parseInt(lc.offsetY, 10) : 16)),
				};
				if (LAUNCHER.oneIcon === "rotate") LAUNCHER.oneIcon = "chat";
				POSITION = cfg.position === "left" ? "left" : "right";
				// Підпис чату в меню — заголовок віджета мовою сторінки, інакше головною мовою
				const labels = (cfg.chatLabels && typeof cfg.chatLabels === "object" && cfg.chatLabels) || {};
				const pageLang = String(document.documentElement.lang || navigator.language || "").toLowerCase().split("-")[0];
				CHAT_LABEL = String(labels[pageLang] || labels[cfg.primaryLocale] || CHAT_LABEL).slice(0, 80);

				initLoader();
			} else console.warn("[LiveChat] domain not allowed");
		})
		.catch(() => {});

	function initLoader() {
		const D = LAUNCHER.offsetX, // відступ від бічного краю екрана
			DY = LAUNCHER.offsetY, // відступ від низу
			BTN = { s: 44, m: 52, l: 60 }[LAUNCHER.size] || 52, // розмір кнопок
			RAD = { square: "0", small: "6px", medium: "12px", round: "50%" }[LAUNCHER.radius] || "0",
			SIDE = POSITION === "left" ? "left" : "right", // бік екрана
			OTHER = SIDE === "left" ? "right" : "left";

		// ─────────────────────────────────────────────────────────
		// 3. Дочірні кнопки MFB-меню
		//    Дані приходять із сервера через cfg.appearance.extraButtons
		//    (див. читач у .then(cfg) на початку файлу).
		//    Структура елемента: { label, href, bg, svg }
		// ─────────────────────────────────────────────────────────
		const SHOW_MFB = EXTRA_BUTTONS_ENABLED && EXTRA_BUTTONS.length > 0;

		// ─────────────────────────────────────────────────────────
		// 4. Загальні стилі: док, кнопки чату, iframe-панель, badge
		// ─────────────────────────────────────────────────────────
		const style = document.createElement("style");
		style.textContent = `
      /* Док із двома кнопками в ряд: [чат] [MFB-тогл] */
      #lc-dock { position: fixed; ${SIDE}: ${D}px; bottom: ${DY}px; z-index: 2147483001;
                 display: flex; align-items: flex-end; gap: 15px; }

      /* Кнопки чату та закриття (у доці, у потоці) */
      .lc-fab { position: relative; width: ${BTN}px; height: ${BTN}px; color: #fff;
                background: ${BRAND_COLOR}; border: 0; cursor: pointer;
                display: flex; align-items: center; justify-content: center;
                border-radius: ${RAD}; transition: transform .15s ease; }
      .lc-fab:hover { transform: scale(1.06); }
      .lc-fab svg { width: 24px; height: 24px; fill: #fff; }
      #lc-close { display: none; }  /* показуємо замість кнопки чату при відкритті */

      #lc-badge { position: absolute; top: -2px; right: -2px; background: #e5342b; color: #fff;
                  min-width: 18px; height: 18px; font: 11px/18px 'Lato',sans-serif;
                  text-align: center; padding: 0 4px; display: none; }

      #lc-panel { position: fixed; bottom: ${DY + 16 + BTN}px; ${SIDE}: ${D}px;
                  width: 377px; height: 520px; max-height: calc(100vh - ${DY + 16 + BTN + 24}px);
                  border: 0;
                  border: 1px solid ${BRAND_COLOR};
                  background: #fff; z-index: 99999999999;
                  opacity: 0; transform: translateY(16px);
                  visibility: hidden; pointer-events: none;
                  transition: opacity .25s ease, transform .25s ease, visibility 0s linear .25s; }
      #lc-panel.open { opacity: 1; transform: translateY(0);
                  visibility: visible; pointer-events: auto;
                  transition: opacity .25s ease, transform .25s ease, visibility 0s linear 0s; }

      #lc-panel.max { top: 0; ${SIDE}: 0; bottom: 0; width: 377px; height: 100%;
                      max-height: none; border-radius: 0; transform: translateX(${SIDE === "left" ? -16 : 16}px); }
      #lc-panel.max.open { transform: translateX(0); }

      @media (max-width: 480px) {
        #lc-panel, #lc-panel.max { top: 0; right: 0; bottom: 0; left: 0;
          width: 100%; height: 100%; max-height: none; border-radius: 0;
          transform: translateY(16px); }
        #lc-panel.open, #lc-panel.max.open { transform: translateY(0); }
      }
    `;
		document.head.appendChild(style);

		// ─────────────────────────────────────────────────────────
		// 5. Стилі MFB-кнопки (+/×) та її дочірніх кнопок
		//
		//    ВАЖЛИВО: розкриття/закриття тепер керується ТІЛЬКИ класом
		//    .lc-open (його ставить/знімає JS). Жодних :hover-правил,
		//    бо на мобільних :hover "залипає" після тапу і ламає тогл.
		//    Ховер на десктопі реалізовано в JS (mouseenter/mouseleave).
		// ─────────────────────────────────────────────────────────
		const styleMfb = document.createElement("style");
		styleMfb.textContent = `
      .mfb-component__wrap { position: relative; display: inline-flex; -webkit-tap-highlight-color: transparent; }
      .mfb-component__wrap.lc-busy { pointer-events: none; }   /* поки чат відкритий — меню не чіпаємо */

      .mfb-component__button--main { position: relative; width: ${BTN}px; height: ${BTN}px;
        border: 0; padding: 0; margin: 0; background: ${BRAND_COLOR}; color: #fff; cursor: pointer;
        z-index: 20; display: flex; align-items: center; justify-content: center; text-decoration: none;
        border-radius: ${RAD}; transition: transform .15s ease; }
      .mfb-component__button--main:hover { transform: scale(1.06); }

      /* Іконки + та × — лежать одна на одній, перемикаються через opacity/rotate */
      .mfb-component__main-icon--resting, .mfb-component__main-icon--active {
        position: absolute; top: 50%; left: 50%; width: 24px; height: 24px; margin: -12px 0 0 -12px;
        fill: #fff; transition: opacity .2s ease, transform .2s ease; }
      .mfb-component__main-icon--active { opacity: 0; transform: rotate(-90deg); }

      /* Стан "меню відкрите" — єдине джерело істини для +/× */
      .mfb-component__wrap.lc-open .mfb-component__main-icon--resting { opacity: 0; transform: rotate(90deg); }
      .mfb-component__wrap.lc-open .mfb-component__main-icon--active { opacity: 1; transform: rotate(0); }

      .mfb-component__list { list-style: none; margin: 0; padding: 0;
        position: absolute; left: 0; bottom: 0; width: ${BTN}px; }
      .mfb-component__list > li { position: absolute; left: 0; bottom: 0; width: ${BTN}px;
        padding: 8px 0; margin: -8px 0;                        /* зона наведення без розривів */
        opacity: 0; transform: translateY(0) scale(0);
        transition: transform .3s cubic-bezier(.4,0,.2,1), opacity .3s; }

      /* Стан "меню відкрите" — дочірні кнопки виїжджають угору */
      .mfb-component__wrap.lc-open .mfb-component__list > li { opacity: 1;
        transform: translateY(calc(var(--i) * -${BTN + 12}px)) scale(1);
        transition-delay: calc(var(--i) * .04s); }

      .mfb-component__button--child { position: relative; display: flex; align-items: center;
        justify-content: center; width: ${BTN}px; height: ${BTN}px; color: #fff; border: 0;
        cursor: pointer; text-decoration: none; border-radius: ${RAD};
        transition: transform .15s ease; }
      .mfb-component__button--child:hover { transform: scale(1.06); }
      .mfb-component__button--child svg { width: 24px; height: 24px; fill: #fff; }
      .mfb-component__button--child[data-label]::after { content: attr(data-label);
        position: absolute; ${SIDE}: ${BTN + 12}px; top: 50%; transform: translateY(-50%);
        white-space: nowrap; background: rgba(0,0,0,.72); color: #fff;
        font: 12px/1 'Lato', sans-serif; padding: 6px 9px; border-radius: 4px;
        opacity: 0; transition: opacity .2s; pointer-events: none; }
      .mfb-component__wrap.lc-open .mfb-component__button--child[data-label]:hover::after { opacity: 1; }

      /* Іконки одиночної кнопки, що чергуються (режим "одна кнопка", іконка "по черзі") */
      .mfb-component__main-icon--resting.lc-rot { opacity: 0; transform: scale(.6); }
      .mfb-component__main-icon--resting.lc-rot.lc-on { opacity: 1; transform: scale(1); }
      .mfb-component__wrap.lc-open .mfb-component__main-icon--resting.lc-rot.lc-on { opacity: 0; transform: rotate(90deg); }

      /* Пульсація: кільце під кнопкою (::before), сама кнопка не рухається — ховер і кліки як були.
         Серія: N хвиль по ~1,1 с, далі пауза до кінця циклу (частота — з налаштувань). */
      .lc-pulse::before { content: ""; position: absolute; inset: 0; pointer-events: none; border-radius: inherit;
        animation: lc-pulse ${LAUNCHER.pulseEvery}s ease-out var(--lc-pd, 3s) infinite; }
      @keyframes lc-pulse { ${pulseFrames(LAUNCHER.pulseEvery, LAUNCHER.pulseWaves)} }
      @media (prefers-reduced-motion: reduce) { .lc-pulse::before { animation: none; } }
    `;
		document.head.appendChild(styleMfb);

		// ─────────────────────────────────────────────────────────
		// 6. Кнопка виклику чату (ліва)
		// ─────────────────────────────────────────────────────────
		const openBtn = document.createElement("button");
		openBtn.id = "lc-open";
		openBtn.className = "lc-fab";
		openBtn.setAttribute("aria-label", "Чат");
		openBtn.innerHTML = iconSvg(LAUNCHER.chatIcon) + '<span id="lc-badge"></span>';

		// Кнопка закриття — на місці кнопки чату при відкритті
		const closeBtn = document.createElement("button");
		closeBtn.id = "lc-close";
		closeBtn.className = "lc-fab";
		closeBtn.setAttribute("aria-label", "Закрити");
		closeBtn.innerHTML = `<svg viewBox="0 0 24 24"><path d="M18.3 5.7 12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7 2.9 18.3 9.2 12 2.9 5.7 4.3 4.3l6.3 6.3 6.3-6.3z"/></svg>`;

		// ─────────────────────────────────────────────────────────
		// 7. Головна MFB-кнопка (+/×) та її дочірні кнопки
		//    Створюється ЛИШЕ якщо enabled && items.length > 0.
		// ─────────────────────────────────────────────────────────
		let mfbWrap = null;
		let mainBtn = null;
		// Режим "одна кнопка": чат — пункт меню, док показує лише головну кнопку (без додаткових кнопок — лише чат)
		const ONE = LAUNCHER.mode === "one" && SHOW_MFB;
		let rotTimer = null;

		if (SHOW_MFB) {
			mfbWrap = document.createElement("div");
			mfbWrap.className = "mfb-component__wrap";

			// Використовуємо <button>, а не <a href="#">, щоб клік гарантовано
			// доходив і не спрацьовував перехід за якорем.
			mainBtn = document.createElement("button");
			mainBtn.type = "button";
			mainBtn.className = "mfb-component__button--main";
			mainBtn.setAttribute("aria-label", "Контакти");
			mainBtn.setAttribute("aria-expanded", "false");
			const activeIcon = `<svg class="mfb-component__main-icon--active" viewBox="0 0 24 24"><path d="M18.3 5.7 12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7 2.9 18.3 9.2 12 2.9 5.7 4.3 4.3l6.3 6.3 6.3-6.3z"/></svg>`;
			const baseIcon = ONE ? LAUNCHER.oneIcon : "plus";
			mainBtn.innerHTML = iconSvg(baseIcon, "mfb-component__main-icon--resting" + (LAUNCHER.rotate ? " lc-rot lc-on" : "")) + activeIcon;
			if (LAUNCHER.rotate) {
				// Чергування іконок: основна іконка кнопки й іконки доданих кнопок (до 5).
				// Одна кнопка — ще й іконка чату. Власні SVG кнопок теж беруть участь (як у самих кнопках).
				const seen = [baseIcon];
				const activeEl = mainBtn.querySelector(".mfb-component__main-icon--active");
				const add = (node) => {
					node.classList.add("mfb-component__main-icon--resting", "lc-rot");
					mainBtn.insertBefore(node, activeEl);
				};
				const tmp = document.createElement("div");
				const pushIcon = (key, svg) => {
					if (seen.length >= 5) return;
					if (key && ICONS[key]) {
						if (seen.indexOf(key) >= 0) return;
						seen.push(key);
						tmp.innerHTML = iconSvg(key);
					} else if (svg) {
						seen.push(svg);
						tmp.innerHTML = svg;
					} else return;
					const node = tmp.querySelector("svg");
					if (node) add(node);
				};
				if (ONE) pushIcon(LAUNCHER.chatIcon, "");
				EXTRA_BUTTONS.forEach((b) => pushIcon(b.icon, b.icon ? "" : b.svg));
				const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
				const rots = mainBtn.querySelectorAll(".lc-rot");
				if (rots.length > 1 && !reduce) {
					let k = 0;
					rotTimer = setInterval(() => {
						if (mfbWrap.classList.contains("lc-open") || document.hidden) return;
						rots[k].classList.remove("lc-on");
						k = (k + 1) % rots.length;
						rots[k].classList.add("lc-on");
					}, LAUNCHER.rotateEvery * 1000);
				}
			}

			mainBtn.addEventListener("click", (e) => {
				e.preventDefault();
				e.stopPropagation();
				if (mfbWrap.classList.contains("lc-busy")) return;
				const isOpenMenu = mfbWrap.classList.toggle("lc-open");
				mainBtn.setAttribute("aria-expanded", isOpenMenu ? "true" : "false");
			});

			mfbWrap.appendChild(mainBtn);

			// ── Список дочірніх кнопок ──
			const mfbList = document.createElement("ul");
			mfbList.className = "mfb-component__list";
			// Режим "одна кнопка": чат — найближчим до кнопки (first) або найвищим (last)
			const shift = ONE && LAUNCHER.chatPosition === "first" ? 1 : 0;
			if (ONE) {
				const li = document.createElement("li");
				li.style.setProperty("--i", shift ? 1 : EXTRA_BUTTONS.length + 1);
				const chatItem = document.createElement("button");
				chatItem.type = "button";
				chatItem.className = "mfb-component__button--child";
				chatItem.setAttribute("data-label", CHAT_LABEL);
				chatItem.setAttribute("aria-label", CHAT_LABEL);
				chatItem.style.background = BRAND_COLOR;
				chatItem.innerHTML = iconSvg(LAUNCHER.chatIcon);
				chatItem.addEventListener("click", (e) => {
					e.preventDefault();
					e.stopPropagation();
					open();
				});
				li.appendChild(chatItem);
				mfbList.appendChild(li);
			}
			EXTRA_BUTTONS.forEach((b, i) => {
				const li = document.createElement("li");
				li.style.setProperty("--i", i + 1 + shift);
				const isLink = !!b.href;
				const el = document.createElement(isLink ? "a" : "button");
				el.className = "mfb-component__button--child";
				if (isLink) {
					el.href = b.href;
					el.target = "_blank";
					el.rel = "noopener";
				}
				if (b.label) el.setAttribute("data-label", b.label);
				el.setAttribute("aria-label", b.label || "Кнопка");
				el.style.background = b.bg || BRAND_COLOR;
				el.innerHTML = b.svg || "";
				li.appendChild(el);
				mfbList.appendChild(li);
			});
			mfbWrap.appendChild(mfbList);

			// ── Ховер на десктопі ──
			if (window.matchMedia("(hover: hover)").matches) {
				mfbWrap.addEventListener("mouseenter", () => {
					if (mfbWrap.classList.contains("lc-busy")) return;
					mfbWrap.classList.add("lc-open");
					mainBtn.setAttribute("aria-expanded", "true");
				});
				mfbWrap.addEventListener("mouseleave", () => {
					mfbWrap.classList.remove("lc-open");
					mainBtn.setAttribute("aria-expanded", "false");
				});
			}
		}

		// ─────────────────────────────────────────────────────────
		// 9. Док: [чат/закрити] зліва, [MFB +/×] справа
		// ─────────────────────────────────────────────────────────
		const dock = document.createElement("div");
		dock.id = "lc-dock";
		dock.appendChild(openBtn);
		dock.appendChild(closeBtn);
		if (mfbWrap) dock.appendChild(mfbWrap);
		document.body.appendChild(dock);
		if (ONE) {
			// Одна кнопка: кнопку чату ховаємо (чат — у меню), лічильник непрочитаних — на головній кнопці
			openBtn.style.display = "none";
			mainBtn.appendChild(document.getElementById("lc-badge"));
		}

		// Закриття MFB-меню при кліку поза ним
		if (mfbWrap) {
			document.addEventListener("click", (e) => {
				if (!mfbWrap.contains(e.target)) {
					mfbWrap.classList.remove("lc-open");
					mainBtn.setAttribute("aria-expanded", "false");
				}
			});
		}

		// ─────────────────────────────────────────────────────────
		// 10. iframe чату
		// ─────────────────────────────────────────────────────────
		const panel = document.createElement("iframe");
		panel.id = "lc-panel";
		panel.setAttribute("title", "Live chat");
		panel.setAttribute("referrerpolicy", "origin-when-cross-origin");
		panel.setAttribute("allow", "autoplay");
		panel.src = SERVER_URL + "/chat/frame.html?siteId=" + encodeURIComponent(SITE_ID) + "&page=" + encodeURIComponent(location.href);
		document.body.appendChild(panel);

		const badge = document.getElementById("lc-badge");
		let isOpen = false,
			maximized = false;

		function post(type) {
			if (panel.contentWindow) panel.contentWindow.postMessage({ type }, APP_ORIGIN);
		}
		function setBadge(n) {
			if (n > 0) {
				badge.textContent = n > 99 ? "99+" : String(n);
				badge.style.display = "block";
			} else {
				badge.style.display = "none";
			}
		}
		function showOpen() {
			if (ONE) mfbWrap.style.display = "";
			else openBtn.style.display = "flex";
			closeBtn.style.display = "none";
		}
		function showClose() {
			if (ONE) mfbWrap.style.display = "none";
			else openBtn.style.display = "none";
			closeBtn.style.display = "flex";
		}

		// ─────────────────────────────────────────────────────────
		// Пульсація кнопок
		//  - що пульсує: одна кнопка — головна; дві — чат, "+" або по черзі (друга із затримкою пів циклу);
		//  - не пульсує: поки чат чи меню відкриті; після першої взаємодії (запам'ятовується на N днів);
		//  - непрочитане повідомлення оператора — кнопка, що відкриває чат, пульсує завжди (якщо увімкнено).
		// ─────────────────────────────────────────────────────────
		const PULSE_KEY = "lc_pulse_seen_" + SITE_ID;
		let pulseSeen = false;
		let unreadPulse = false;
		try {
			const t = Number(localStorage.getItem(PULSE_KEY) || 0);
			pulseSeen = LAUNCHER.rememberDays > 0 && t > 0 && Date.now() - t < LAUNCHER.rememberDays * 86400000;
		} catch (e) {}
		const hexA = (hex, a) => {
			let h = String(hex || "").replace("#", "");
			if (h.length === 3) h = h.replace(/./g, "$&$&");
			const n = parseInt(h, 16);
			return isNaN(n) || h.length !== 6 ? "rgba(0,127,255," + a + ")" : "rgba(" + ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + a + ")";
		};
		const soft = LAUNCHER.pulseStrength === "soft";
		function setPulse(el, on, delay) {
			if (!el) return;
			el.classList.toggle("lc-pulse", !!on);
			if (on) {
				el.style.setProperty("--lc-pc", hexA(BRAND_COLOR, soft ? 0.35 : 0.55));
				el.style.setProperty("--lc-pr", soft ? "10px" : "16px");
				el.style.setProperty("--lc-pd", delay || "3s");
			}
		}
		function updatePulse() {
			const menuOpen = !!(mfbWrap && mfbWrap.classList.contains("lc-open"));
			const quiet = isOpen || menuOpen;
			const chatBtn = ONE ? mainBtn : openBtn;
			const plain = !quiet && !pulseSeen && LAUNCHER.pulse !== "off";
			const unread = !quiet && unreadPulse && LAUNCHER.pulseUnread;
			if (ONE || !mainBtn) {
				setPulse(chatBtn, plain || unread, unread ? "0s" : "3s");
				return;
			}
			const p = LAUNCHER.pulse;
			setPulse(openBtn, unread || (plain && (p === "chat" || p === "alternate")), unread ? "0s" : "3s");
			setPulse(mainBtn, !unread && plain && (p === "mfb" || p === "alternate"), p === "alternate" ? 3 + LAUNCHER.pulseEvery / 2 + "s" : "3s");
		}
		function pulseDone() {
			if (pulseSeen) return;
			pulseSeen = true;
			if (LAUNCHER.rememberDays > 0) {
				try {
					localStorage.setItem(PULSE_KEY, String(Date.now()));
				} catch (e) {}
			}
			updatePulse();
		}
		// Перша взаємодія з кнопками — пульсацію знято
		dock.addEventListener("click", pulseDone, true);
		if (mfbWrap) {
			mfbWrap.addEventListener("mouseenter", () => setTimeout(pulseDone, 0));
			// Меню відкрилось / закрилось (клік, наведення) — оновити стан
			new MutationObserver(updatePulse).observe(mfbWrap, { attributes: true, attributeFilter: ["class"] });
		}

		// ── Відкриття чату ──
		function open() {
			panel.classList.add("open");
			isOpen = true;
			unreadPulse = false;
			setBadge(0);
			post("lc:open");
			showClose();
			updatePulse();

			// згортаємо MFB-меню і блокуємо його, поки чат відкритий
			if (mfbWrap) {
				mfbWrap.classList.remove("lc-open");
				mainBtn.setAttribute("aria-expanded", "false");
				mfbWrap.classList.add("lc-busy");
			}
		}

		// ── Закриття чату ──
		function close() {
			panel.classList.remove("open");
			isOpen = false;
			post("lc:close");
			showOpen();
			if (mfbWrap) mfbWrap.classList.remove("lc-busy"); // чат закрито — меню знову активне
			updatePulse();
			// .max знімаємо ПІСЛЯ анімації зникнення, щоб не було стрибка розміру
			if (maximized) {
				maximized = false;
				setTimeout(() => {
					if (!isOpen) panel.classList.remove("max");
				}, 260);
			}
		}

		function maximize() {
			panel.classList.add("max");
			maximized = true;
			post("lc:maximized");
		}
		function restore() {
			panel.classList.remove("max");
			maximized = false;
			post("lc:restored");
		}

		openBtn.onclick = open;
		closeBtn.onclick = close;
		updatePulse();

		// ─────────────────────────────────────────────────────────
		// 11. Пробудження аудіо в iframe при першій взаємодії зі сторінкою
		// ─────────────────────────────────────────────────────────
		function wakeAudio() {
			if (panel.contentWindow) panel.contentWindow.postMessage({ type: "lc:wake-audio" }, APP_ORIGIN);
		}
		["click", "keydown", "touchstart"].forEach((ev) => document.addEventListener(ev, wakeAudio, { once: true }));

		// ─────────────────────────────────────────────────────────
		// 12. Картка товару (JSON-LD)
		// ─────────────────────────────────────────────────────────
		function pickProductNode(json) {
			const nodes = [];
			const push = (x) => {
				if (x && typeof x === "object") nodes.push(x);
			};
			if (Array.isArray(json)) json.forEach(push);
			else {
				push(json);
				if (Array.isArray(json["@graph"])) json["@graph"].forEach(push);
			}
			return (
				nodes.find((n) => {
					const t = n["@type"];
					return t === "Product" || (Array.isArray(t) && t.includes("Product"));
				}) || null
			);
		}

		function normAvailability(a) {
			const s = String(a || "").toLowerCase();
			if (s.includes("instock") || s.includes("in_stock")) return "in";
			if (s.includes("outofstock") || s.includes("soldout")) return "out";
			if (s.includes("preorder")) return "preorder";
			if (s.includes("backorder")) return "backorder";
			return "";
		}

		function firstImage(img) {
			if (!img) return "";
			if (typeof img === "string") return img;
			if (Array.isArray(img)) {
				const f = img[0];
				return typeof f === "string" ? f : (f && f.url) || "";
			}
			if (typeof img === "object") return img.url || "";
			return "";
		}

		// Повноекранний перегляд фото — малюємо в сторінці-господарі (поза iframe)
		let lightboxEl = null;
		function openLightbox(url) {
			if (!url) return;
			if (!lightboxEl) {
				lightboxEl = document.createElement("div");
				lightboxEl.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.88);" + "display:flex;align-items:center;justify-content:center;z-index:2147483647;cursor:zoom-out";
				const img = document.createElement("img");
				img.style.cssText = "max-width:92%;max-height:92%;border-radius:4px;box-shadow:0 10px 40px rgba(0,0,0,.5)";
				lightboxEl.appendChild(img);
				lightboxEl.addEventListener("click", () => {
					lightboxEl.style.display = "none";
				});
				document.body.appendChild(lightboxEl);
			}
			lightboxEl.querySelector("img").src = url;
			lightboxEl.style.display = "flex";
		}

		// закриття lightbox по Esc
		document.addEventListener("keydown", (e) => {
			if (e.key === "Escape" && lightboxEl && lightboxEl.style.display === "flex") {
				lightboxEl.style.display = "none";
			}
		});

		function readProduct() {
			try {
				const scripts = document.querySelectorAll('script[type="application/ld+json"]');
				let node = null;
				for (const s of scripts) {
					let json;
					try {
						json = JSON.parse(s.textContent);
					} catch (e) {
						continue;
					}
					node = pickProductNode(json);
					if (node) break;
				}
				if (!node) return null;

				// offers буває обʼєктом або масивом
				let offer = node.offers;
				if (Array.isArray(offer)) offer = offer[0] || {};
				offer = offer || {};

				const brand = node.brand && (typeof node.brand === "string" ? node.brand : node.brand.name);

				const rating = node.aggregateRating || {};
				const product = {
					name: node.name || "",
					url: offer.url || node.url || location.href,
					sku: node.sku || node.mpn || node.productID || "",
					gtin: node.gtin13 || node.gtin || node.gtin12 || node.gtin14 || node.gtin8 || "",
					image: firstImage(node.image),
					description: (node.description || "").slice(0, 500),
					price: offer.price != null ? String(offer.price) : "",
					currency: offer.priceCurrency || "",
					availability: normAvailability(offer.availability),
					inventory: offer.inventoryLevel != null ? String(offer.inventoryLevel) : "",
					brand: brand || "",
					rating: rating.ratingValue != null ? String(rating.ratingValue) : "",
					reviewCount: rating.reviewCount != null ? String(rating.reviewCount) : "",
				};
				if (!product.name) return null;
				return product;
			} catch (e) {
				return null;
			}
		}

		let lastProductKey = "";
		function sendProduct() {
			if (!PRODUCT_CARD) return;
			const p = readProduct();
			const key = p ? p.url + "|" + p.sku + "|" + p.price : "";
			if (key === lastProductKey) {
				return;
			}
			lastProductKey = key;
			if (panel.contentWindow) {
				panel.contentWindow.postMessage({ type: "lc:product", product: p }, APP_ORIGIN);
			}
		}

		// ─────────────────────────────────────────────────────────
		// 13. Обмін повідомленнями з iframe
		// ─────────────────────────────────────────────────────────
		window.addEventListener("message", (e) => {
			if (e.origin !== APP_ORIGIN) return;
			if (e.source !== panel.contentWindow) return;
			const d = e.data || {};
			if (d.type === "lc:unread") {
				if (!isOpen) {
					setBadge(d.count | 0);
					unreadPulse = (d.count | 0) > 0;
					updatePulse();
				}
			} else if (d.type === "lc:ready") {
				if (isOpen) post("lc:open");
				if (panel.contentWindow) panel.contentWindow.postMessage({ type: "lc:device", mobile: window.matchMedia("(max-width: 768px)").matches }, APP_ORIGIN);
				sendProduct();
			} else if (d.type === "lc:request-open") {
				if (!isOpen) open();
			} else if (d.type === "lc:request-close") {
				close();
			} else if (d.type === "lc:request-maximize") {
				maximize();
			} else if (d.type === "lc:request-restore") {
				restore();
			} else if (d.type === "lc:lightbox") {
				openLightbox(d.url);
			}
		});

		// Esc закриває чат
		document.addEventListener("keydown", (e) => {
			if (e.key === "Escape" && isOpen) close();
		});

		// ─────────────────────────────────────────────────────────
		// 14. Перше читання товару + реакція на SPA-навігацію
		// ─────────────────────────────────────────────────────────
		setTimeout(sendProduct, 1500);

		(function watchUrl() {
			let lastHref = location.href;
			const check = () => {
				if (location.href !== lastHref) {
					lastHref = location.href;
					setTimeout(sendProduct, 800);
				}
			};
			["pushState", "replaceState"].forEach((fn) => {
				const orig = history[fn];
				history[fn] = function () {
					const r = orig.apply(this, arguments);
					check();
					return r;
				};
			});
			window.addEventListener("popstate", check);
		})();
	}
})(window, document);
