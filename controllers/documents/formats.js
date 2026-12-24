"use strict";

/**
 * Формати друкованих форм. w, h, margin — мм; roll — рулон чекового принтера: висота PDF — за вмістом.
 */
const FORMATS = {
	a4: { w: 210, h: 297, margin: 12 },
	a4_landscape: { w: 297, h: 210, margin: 12 },
	a5: { w: 148, h: 210, margin: 9 },
	a5_landscape: { w: 210, h: 148, margin: 9 },
	receipt80: { w: 80, h: 297, margin: 3, roll: true },
	receipt58: { w: 58, h: 297, margin: 2, roll: true },
	label100x150: { w: 100, h: 150, margin: 4 },
	label100x100: { w: 100, h: 100, margin: 4 },
	label58x40: { w: 58, h: 40, margin: 2 },
};
const of = (code) => (Object.prototype.hasOwnProperty.call(FORMATS, code) ? FORMATS[code] : FORMATS.a4);

/** Розміри штрихкодів і QR-кодів, якщо їх не задає сам шаблон */
const CODES_CSS = `.code { display: inline-block; vertical-align: middle; }
.code-barcode, .code-ean13 { width: 45mm; height: 14mm; }
.code-qr { width: 26mm; height: 26mm; }
`;

/** Стилі сторінки: розмір для друку й PDF і аркуш того самого розміру на екрані */
function css(code, own) {
	const f = of(code);
	// Власні стилі A4 можуть мати свої поля сторінки — не перебиваємо
	if (code === "a4" && /@page/.test(own || "")) return "";
	return `
@page { size: ${f.w}mm ${f.h}mm; margin: ${f.margin}mm; }
.doc { max-width: ${f.w - 2 * f.margin}mm; }
@media screen { body { width: ${f.w}mm; ${f.roll ? "" : `min-height: ${f.h}mm; `}box-sizing: border-box; padding: ${f.margin}mm; margin: 8px auto; border: 1px dashed #999; } }`;
}

module.exports = { FORMATS, CODES_CSS, of, css };
