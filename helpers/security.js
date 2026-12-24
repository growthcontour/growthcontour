"use strict";

/**
 * Спільні безпечні перевірки й перетворення. Використовувати замість власних регулярних виразів:
 *   isEmail(v)            — email без регулярних виразів зі зворотним пошуком (validator.isEmail, до 254 символів);
 *   own(obj, key)         — ключ належить самому об'єкту (не __proto__, constructor, toString…);
 *   pick(obj, key)        — значення лише власного ключа, інакше undefined (словники, які обираються даними запиту);
 *   str(v, max)           — лише рядок або число → рядок до max символів; масив / об'єкт → "" (підміна типу параметра);
 *   htmlToText(html)      — HTML → текст без тегів (sanitize-html), сутності розкодовуються;
 *   cssSafe(css)          — CSS, що не може закрити <style> і вставити HTML;
 *   addScriptNonce(html)  — nonce до кожного відкривального <script>, лінійний розбір без регулярних виразів по вмісту.
 *
 * Вихідні запити за адресами від користувачів (вебхуки, сайти-інтеграції, фото за URL, збагачення лідів):
 *   assertPublicUrl(url)  — лише http(s), хост розв'язується лише в публічні IP (не localhost, не приватні мережі,
 *                           не link-local / metadata хмари 169.254.169.254, не multicast); інакше помилка code "ERR_URL_BLOCKED";
 *   safeFetch(url, opts)  — fetch з тією самою перевіркою на кожному перенаправленні (до 5), redirect "follow" обробляється вручну.
 *   Виняток для власної мережі: OUTBOUND_ALLOW_PRIVATE=true або OUTBOUND_ALLOW_HOSTS=host1,host2 у .env
 *   (наприклад, сайт і система на одному сервері з адресою в локальній мережі).
 */
const validator = require("validator");
const sanitizeHtml = require("sanitize-html");

const isEmail = (v) => {
	if (typeof v !== "string") return false;
	const s = v.trim();
	return s.length > 0 && s.length <= 254 && validator.isEmail(s);
};

const own = (obj, key) => obj !== null && obj !== undefined && (typeof key === "string" || typeof key === "number") && Object.prototype.hasOwnProperty.call(obj, key);

const pick = (obj, key) => (own(obj, key) ? obj[key] : undefined);

const str = (v, max = 1000) => (typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) ? String(v).slice(0, max) : "");

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };
const decodeEntities = (s) =>
	String(s)
		.replace(/&#(\d{1,7});/g, (m, n) => (Number(n) <= 0x10ffff ? String.fromCodePoint(Number(n)) : m))
		.replace(/&#x([0-9a-f]{1,6});/gi, (m, n) => (parseInt(n, 16) <= 0x10ffff ? String.fromCodePoint(parseInt(n, 16)) : m))
		.replace(/&([a-z#0-9]{2,8});/gi, (m, n) => (own(ENT, n) ? ENT[n] : m));

/** HTML → простий текст: теги прибирає sanitize-html (вміст script / style відкидається), сутності розкодовуються */
const htmlToText = (html) => decodeEntities(sanitizeHtml(String(html || ""), { allowedTags: [], allowedAttributes: {} }));

/** CSS усередині <style>: "<" екранується як \3c — закрити тег і вставити розмітку неможливо */
const cssSafe = (css) => String(css || "").replace(/</g, "\\3c ");

/**
 * nonce до відкривальних тегів <script> верхнього рівня. Вміст скриптів (рядки на кшталт "<script>" у коді) не змінюється:
 * після відкривального тегу пошук іде до найближчого "</script" (як у браузері).
 * @param {string} html
 * @param {string} attr — готовий атрибут, наприклад nonce="…"
 */
function addScriptNonce(html, attr) {
	const src = String(html);
	const low = src.toLowerCase();
	let out = "";
	let pos = 0;
	for (;;) {
		const open = low.indexOf("<script", pos);
		if (open === -1) break;
		const next = low.charAt(open + 7);
		if (next && !/[\s>/]/.test(next)) {
			out += src.slice(pos, open + 7);
			pos = open + 7;
			continue;
		}
		const end = low.indexOf(">", open);
		if (end === -1) break;
		const tag = low.slice(open, end);
		out += src.slice(pos, open);
		out += /\snonce\s*=/.test(tag) ? src.slice(open, end + 1) : "<script " + attr + src.slice(open + 7, end + 1);
		const close = low.indexOf("</script", end + 1);
		if (close === -1) {
			out += src.slice(end + 1);
			return out;
		}
		out += src.slice(end + 1, close);
		pos = close;
		out += src.slice(pos, pos + 8);
		pos += 8;
	}
	return out + src.slice(pos);
}

/* ─── Вихідні запити: захист від SSRF ─── */

const net = require("net");
const dns = require("dns").promises;

const BLOCKED = new net.BlockList();
for (const [ip, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
])
	BLOCKED.addSubnet(ip, prefix, "ipv4");
for (const [ip, prefix] of [
	["::", 128],
	["::1", 128],
	["64:ff9b::", 96],
	["100::", 64],
	["2001:db8::", 32],
	["fc00::", 7],
	["fe80::", 10],
	["ff00::", 8],
])
	BLOCKED.addSubnet(ip, prefix, "ipv6");

/** IPv4-mapped IPv6 (::ffff:10.0.0.1) перевіряється як IPv4 */
function isPublicIp(ip) {
	const v = net.isIP(ip);
	if (!v) return false;
	if (v === 6) {
		const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
		if (m) return !BLOCKED.check(m[1], "ipv4");
		return !BLOCKED.check(ip, "ipv6");
	}
	return !BLOCKED.check(ip, "ipv4");
}

const allowPrivate = () => /^(1|true|yes)$/i.test(String(process.env.OUTBOUND_ALLOW_PRIVATE || ""));
const allowHosts = () =>
	String(process.env.OUTBOUND_ALLOW_HOSTS || "")
		.split(",")
		.map((h) => h.trim().toLowerCase())
		.filter(Boolean);

function blocked(reason, url) {
	return Object.assign(new Error("Outbound request blocked: " + reason), { code: "ERR_URL_BLOCKED", reason, url: String(url).slice(0, 300) });
}

/**
 * Адреса для вихідного запиту: http(s), без логіна й пароля в адресі, хост — лише публічні IP.
 * @returns {Promise<URL>}
 */
async function assertPublicUrl(input) {
	let u;
	try {
		u = input instanceof URL ? input : new URL(String(input));
	} catch {
		throw blocked("invalid_url", input);
	}
	if (u.protocol !== "https:" && u.protocol !== "http:") throw blocked("protocol", u);
	if (u.username || u.password) throw blocked("credentials", u);
	const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (!host) throw blocked("host", u);
	if (allowPrivate() || allowHosts().includes(host)) return u;
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) throw blocked("local_host", u);
	const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true, verbatim: true }).catch(() => [])).map((a) => a.address);
	if (!ips.length) throw blocked("dns", u);
	for (const ip of ips) if (!isPublicIp(ip)) throw blocked("private_ip", u);
	return u;
}

/**
 * fetch для адрес від користувачів. Кожне перенаправлення перевіряється так само (до 5).
 * redirect: "follow" — перенаправлення обробляються тут; "manual" / "error" — як у звичайному fetch.
 */
async function safeFetch(input, opts = {}) {
	const mode = opts.redirect || "follow";
	let url = await assertPublicUrl(input);
	let o = { ...opts, redirect: "manual" };
	for (let hop = 0; hop <= 5; hop++) {
		const res = await fetch(url, o);
		const loc = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
		if (!loc || mode !== "follow") {
			if (loc && mode === "error") throw Object.assign(new Error("Redirect is not allowed"), { code: "ERR_REDIRECT" });
			return res;
		}
		url = await assertPublicUrl(new URL(loc, url));
		// 303 і 301/302 після POST — далі GET без тіла (як у браузері)
		if (res.status === 303 || ((res.status === 301 || res.status === 302) && o.method && o.method !== "GET" && o.method !== "HEAD")) {
			o = { ...o, method: "GET", body: undefined };
		}
	}
	throw Object.assign(new Error("Too many redirects"), { code: "ERR_TOO_MANY_REDIRECTS" });
}

module.exports = { isEmail, own, pick, str, decodeEntities, htmlToText, cssSafe, addScriptNonce, isPublicIp, assertPublicUrl, safeFetch };
