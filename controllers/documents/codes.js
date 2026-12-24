"use strict";

/**
 * Штрихкоди і QR-коди для друку: SVG без зовнішніх бібліотек (QR — пакет qrcode).
 *   code128(text), ean13(digits), qr(text) → { svg, width, height } або null, якщо значення не кодується
 *   img(kind, value) → "data:image/svg+xml;base64,…" для <img> у документах
 */

/* ─── Code 128 (набір B: ASCII 32–126) ─── */
const PATTERNS = [
	"212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213", "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
	"221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211", "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
	"231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331", "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
	"314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214", "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
	"111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141", "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
	"114131", "311141", "411131", "211412", "211214", "211232", "2331112",
];

const wrap = (width, height, body, extra = "") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"${extra}>${body}</svg>`;
const bar = (x, w, h) => `<rect x="${x}" y="0" width="${w}" height="${h}"/>`;

function code128(text, height = 50) {
	const s = String(text ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 40);
	if (!s) return null;
	const codes = [104];
	for (const ch of s) codes.push(ch.charCodeAt(0) - 32);
	let sum = 104;
	codes.slice(1).forEach((c, i) => (sum += c * (i + 1)));
	codes.push(sum % 103, 106);
	let x = 10;
	let body = "";
	for (const c of codes) {
		const p = PATTERNS[c];
		for (let i = 0; i < p.length; i++) {
			const w = Number(p[i]);
			if (i % 2 === 0) body += bar(x, w, height);
			x += w;
		}
	}
	// preserveAspectRatio none: смуги розтягуються на всю ширину блока
	return { svg: wrap(x + 10, height, body, ' preserveAspectRatio="none"'), width: x + 10, height };
}

/* ─── EAN-13 (8 і 12 цифр доповнюються нулями спереду, як у GTIN) ─── */
const EAN_L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const EAN_PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];
const inv = (b) => [...b].map((c) => (c === "1" ? "0" : "1")).join("");
const rev = (b) => [...b].reverse().join("");
function ean13(value, height = 50) {
	const d = String(value ?? "").replace(/\s/g, "").padStart(13, "0");
	if (!/^\d{13}$/.test(d) || /^0+$/.test(d)) return null;
	const sum = [...d.slice(0, 12)].reduce((a, c, i) => a + Number(c) * (i % 2 ? 3 : 1), 0);
	if (String((10 - (sum % 10)) % 10) !== d[12]) return null;
	const parity = EAN_PARITY[Number(d[0])];
	let bits = "101";
	for (let i = 1; i <= 6; i++) bits += parity[i - 1] === "L" ? EAN_L[d[i]] : rev(inv(EAN_L[d[i]]));
	bits += "01010";
	for (let i = 7; i <= 12; i++) bits += inv(EAN_L[d[i]]);
	bits += "101";
	const body = [...bits].map((b, i) => (b === "1" ? bar(i + 11, 1, height) : "")).join("");
	return { svg: wrap(bits.length + 18, height, body, ' preserveAspectRatio="none"'), width: bits.length + 18, height, bits };
}

/* ─── QR ─── */
function qr(text) {
	const s = String(text ?? "").slice(0, 1500);
	if (!s) return null;
	const { modules } = require("qrcode").create(s, { errorCorrectionLevel: "M" });
	const n = modules.size;
	let path = "";
	for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (modules.data[y * n + x]) path += `M${x + 2} ${y + 2}h1v1h-1z`;
	return { svg: wrap(n + 4, n + 4, `<path d="${path}"/>`, ' shape-rendering="crispEdges"'), width: n + 4, height: n + 4 };
}

const KINDS = { barcode: code128, ean13, qr };
/** Адреса зображення або "", якщо значення не можна закодувати (документ друкується без коду) */
function img(kind, value) {
	try {
		const c = KINDS[kind](value);
		return c ? "data:image/svg+xml;base64," + Buffer.from(c.svg).toString("base64") : "";
	} catch {
		return "";
	}
}

module.exports = { code128, ean13, qr, img, KINDS: Object.keys(KINDS) };
