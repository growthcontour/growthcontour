"use strict";

/**
 * Правила контенту Monomarket (Вимоги до товарного фіда, Структура товарного фіда, 20.11.2026).
 * Лише чисті функції без бази — їх легко перевірити окремо.
 *  - Назва: до 100 символів, без CAPS LOCK, без крапок / ком / тире (крім частини моделі), без спецсимволів,
 *    без слів "Акція", "Знижка", "Розпродаж", "Уцінка", "Copy", "Original", без посилань і контактів;
 *    структура "Особливість + Бренд + Модель + Характеристики + Колір (Вендор-код)".
 *  - Опис: лише теги h5, p, br, ul, li, img (alt="" src="абсолютна адреса").
 *  - Розміри в упаковці: вага в кг, висота / ширина / довжина в см.
 */

// Символи, заборонені в XML 1.0 (керівні, крім \t \n \r) — інакше відхиляється весь файл
const INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

const esc = (v) =>
	String(v == null ? "" : v)
		.replace(INVALID, "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");

// CDATA не може містити "]]>" — розбиваємо послідовність
const cdata = (v) => "<![CDATA[" + String(v == null ? "" : v).replace(INVALID, "").replace(/]]>/g, "]]]]><![CDATA[>") + "]]>";

const tag = (name, value) => (value === null || value === undefined || value === "" ? "" : `<${name}>${esc(value)}</${name}>`);

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", laquo: '"', raquo: '"', ndash: "-", mdash: "-", hellip: "..." };
const decode = (s) =>
	String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
		if (e[0] === "#") {
			const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
		}
		return ENTITIES[e.toLowerCase()] !== undefined ? ENTITIES[e.toLowerCase()] : m;
	});

const TITLE_MAX = 100;
// Заборонені слова в назві (усі відмінки, що трапляються в назвах товарів)
const FORBIDDEN = new Set(["акція", "акції", "акцію", "акційний", "акційна", "акційне", "знижка", "знижки", "знижку", "знижкою", "розпродаж", "розпродажу", "уцінка", "уцінки", "уцінку", "уцінений", "уцінена", "уцінене", "copy", "original"]);
const isAlnum = (ch) => !!ch && /[\p{L}\p{N}]/u.test(ch);
const lettersOf = (w) => w.replace(/[^\p{L}]/gu, "");
const isCaps = (w) => {
	const l = lettersOf(w);
	return l.length > 0 && l === l.toUpperCase() && l !== l.toLowerCase();
};
const capFirst = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/**
 * Назва за правилами Monomarket.
 * @param {string} name — назва товару (з назвою варіанта)
 * @param {object} o — { vendorCode, brand, appendVendorCode }
 * @returns {{ title: string, cut: boolean, caps: boolean }} — cut: назву обрізано; caps: були слова CAPS LOCK
 */
function cleanTitle(name, o = {}) {
	let t = decode(name).replace(INVALID, " ");
	// Посилання, сайти, email, телефони
	t = t
		.replace(/\bhttps?:\/\/\S+/gi, " ")
		.replace(/\bwww\.\S+/gi, " ")
		.replace(/\S+@\S+\.\S+/g, " ")
		.replace(/\b[\p{L}\p{N}-]+\.(com|net|org|ua|com\.ua|shop|store|online|info|biz|eu)\b/giu, " ")
		.replace(/(?:^|\s)(?:тел|tel|phone|телефон)\.?:?(?=\s|$)/giu, " ")
		.replace(/\+?\d[\d\s()-]{8,}\d/g, (m) => (m.replace(/\D/g, "").length >= 10 ? " " : m));
	// Тире-розділювачі між словами → пробіл; дефіс усередині моделі (SW64-W) лишається
	t = t.replace(/[–—]/g, " - ");
	// Спецсимволи й лапки
	t = t.replace(/[§≠≥≤±©®™«»"“”„!?*#$^~`|\\{}[\]<>=_;:@•·°…]/g, " ");
	// Крапки, коми, тире — лише якщо з обох боків літера або цифра без пробілу (3,5 мм; 1.5; SW64-W)
	const chars = Array.from(t);
	t = chars.map((ch, i) => (/[.,-]/.test(ch) && !(isAlnum(chars[i - 1]) && isAlnum(chars[i + 1])) ? " " : ch)).join("");
	// Порожні дужки після чищення
	t = t.replace(/\(\s*\)/g, " ");

	const brandName = String(o.brand || "").trim();
	const brand = brandName.toLowerCase();
	const allCaps = !/\p{Ll}/u.test(t);
	let words = t.split(/\s+/).filter(Boolean);
	words = words.filter((w) => !FORBIDDEN.has(lettersOf(w).toLowerCase()));
	// CAPS LOCK: слова з самих великих літер довші за 4 (без цифр) → малі; абревіатури й бренд лишаються.
	// Якщо вся назва великими — так само для всіх слів довших за 3
	const min = allCaps ? 4 : 5;
	let caps = false;
	words = words.map((w) => {
		if (!isCaps(w) || /\d/.test(w) || lettersOf(w).length < min) return w;
		const out = w.toLowerCase() === brand ? brandName : w.toLowerCase();
		if (out !== w) caps = true;
		return out;
	});
	t = capFirst(words.join(" ").trim());

	const code = String(o.vendorCode || "").trim();
	let suffix = "";
	if (o.appendVendorCode !== false && code && !t.toLowerCase().includes(code.toLowerCase())) suffix = ` (${code})`;
	let cut = false;
	const limit = TITLE_MAX - Array.from(suffix).length;
	if (Array.from(t).length > limit) {
		cut = true;
		const a = Array.from(t).slice(0, limit).join("");
		const sp = a.lastIndexOf(" ");
		t = (sp > limit * 0.6 ? a.slice(0, sp) : a).trim();
	}
	if (suffix && limit < 10) suffix = ""; // надто довгий код — не витісняємо назву
	return { title: (t + suffix).trim(), cut, caps };
}

const ALLOWED = new Set(["h5", "p", "br", "ul", "li", "img"]);
const sanitizeHtml = require("sanitize-html");
const DROP = ["script", "style", "iframe", "object", "embed", "noscript", "svg", "video", "audio", "form", "textarea", "select", "template", "math"];
const PRE_CLEAN = {
	allowedTags: false,
	allowedAttributes: { img: ["src"], a: ["href"] },
	disallowedTagsMode: "discard",
	exclusiveFilter: (frame) => DROP.includes(frame.tag),
	nonTextTags: DROP,
	allowVulnerableTags: false,
};
const FINAL_CLEAN = {
	allowedTags: [...ALLOWED],
	allowedAttributes: { img: ["src", "alt"] },
	allowedSchemes: ["http", "https"],
	allowProtocolRelative: false,
};

/**
 * Опис у дозволених тегах. Заголовки → h5, ol → ul, div → p, таблиці → рядки через br,
 * посилання й решта тегів — лише текст. Відносні адреси фото → абсолютні.
 * @param {string} html
 * @param {string} origin — адреса системи для відносних шляхів (https://host)
 */
function cleanDescription(html, origin) {
	let s = String(html || "").replace(INVALID, " ");
	// Коментарі й небезпечні блоки разом із вмістом прибирає sanitize-html (а не регулярні вирази);
	// звичайні теги лишаються — далі їх перетворюють правила нижче
	s = sanitizeHtml(s, PRE_CLEAN);
	s = s.replace(/<(\/?)h[1-6]\b[^>]*>/gi, "<$1h5>");
	s = s.replace(/<(\/?)ol\b[^>]*>/gi, "<$1ul>");
	s = s.replace(/<(\/?)div\b[^>]*>/gi, "<$1p>");
	s = s.replace(/<\/?(td|th)\b[^>]*>/gi, " ");
	s = s.replace(/<\/tr\s*>/gi, "<br>");
	s = s.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (m, close, name, rest) => {
		name = name.toLowerCase();
		if (!ALLOWED.has(name)) return " ";
		if (name === "br") return "<br>";
		if (name === "img") {
			if (close) return "";
			const src = /\bsrc\s*=\s*"([^"]+)"/i.exec(rest) || /\bsrc\s*=\s*'([^']+)'/i.exec(rest) || /\bsrc\s*=\s*([^\s>]+)/i.exec(rest);
			if (!src) return "";
			let u = decode(src[1]).trim();
			if (u.startsWith("//")) u = "https:" + u;
			else if (u.startsWith("/") && origin) u = origin + u;
			if (!/^https?:\/\//i.test(u)) return "";
			return `<img alt="" src="${u.replace(/"/g, "%22")}">`;
		}
		return `<${close}${name}>`;
	});
	// Вкладені p (div усередині div) і порожні блоки
	s = s.replace(/<p>\s*<p>/g, "<p>").replace(/<\/p>\s*<\/p>/g, "</p>");
	for (let i = 0; i < 3; i++) s = s.replace(/<(p|li|h5|ul)>(\s|&nbsp;|<br>)*<\/\1>/g, "");
	s = s.replace(/(<br>\s*){3,}/g, "<br><br>");
	s = s.replace(/[ \t ]{2,}/g, " ").replace(/\n\s*\n+/g, "\n");
	// Підсумок: лише дозволені теги, у img — лише src http(s)
	return sanitizeHtml(s, FINAL_CLEAN).trim();
}

/** Текст без тегів — щоб зрозуміти, чи опис не порожній */
const plainText = (html) =>
	decode(String(html || "").replace(/<[^>]*>/g, " "))
		.replace(/\s+/g, " ")
		.trim();

/** Штрихкод: лише цифри, EAN-8, UPC-A (12), EAN-13, GTIN-14 */
function normBarcode(v) {
	const s = String(v || "").replace(/[\s-]/g, "");
	if (!s) return { value: "", valid: false, empty: true };
	return { value: s, valid: /^\d{8}$|^\d{12,14}$/.test(s), empty: false };
}

const KG = { kg: 1, g: 0.001, lb: 0.45359237, oz: 0.028349523125 };
const CM = { cm: 1, mm: 0.1, m: 100, in: 2.54 };

/** Число для фіда: крапка, до 3 знаків, без зайвих нулів; 0 і порожнє → null */
const num = (v) => {
	const n = Number(v);
	if (!Number.isFinite(n) || n <= 0) return null;
	return String(Math.round(n * 1000) / 1000);
};
const toKg = (v, unit) => num(Number(v) * (KG[unit] || 1));
const toCm = (v, unit) => num(Number(v) * (CM[unit] || 1));

module.exports = { esc, cdata, tag, decode, cleanTitle, cleanDescription, plainText, normBarcode, toKg, toCm, num, TITLE_MAX };
