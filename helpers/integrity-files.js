"use strict";
/**
 * Спільне для генерації integrity.json (при випуску версії) і перевірки (controllers/common/integrity.js):
 * які файли входять у перевірку і як рахується їхній відбиток.
 *
 * Текстові файли хешуються з переносами рядків, приведеними до \n: git на Windows (core.autocrlf)
 * зберігає їх із \r\n, і без нормалізації кожен файл виглядав би зміненим.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const MANIFEST = path.join(ROOT, "integrity.json");

/** Теки з кодом системи: будь-який зайвий .js / .ejs / .mjs / .cjs у них — підозрілий (можливий вбудований шкідливий файл) */
const CODE_DIRS = ["config", "controllers", "core", "cron", "helpers", "logging", "middlewares", "routes", "utils", "validator", "views"];
const CODE_EXT = /\.(js|mjs|cjs|ejs)$/i;
/**
 * Не перевіряються: залежності, дані, завантаження, журнали, тимчасові й локальні файли.
 * Теки даних — лише там, де їх створює система: тека коду з назвою "logs" (views/pages/…/logs) перевіряється як усі.
 */
const SKIP = /(^|\/)(node_modules|\.git)(\/|$)|^(storage|uploads|public\/uploads|logs|logging\/logs|tmp|coverage|\.github)(\/|$)|^\.env|\.log$|^integrity\.json$/;
const TEXT_EXT = /\.(js|mjs|cjs|ejs|json|sql|css|html|md|txt|svg|yml|yaml|xml|map)$/i;

function hashFile(abs) {
	let buf = fs.readFileSync(abs);
	if (TEXT_EXT.test(abs)) buf = Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
	return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Усі файли з кодових тек (для пошуку зайвих) */
function walkCode() {
	const out = [];
	const walk = (rel) => {
		let list;
		try {
			list = fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of list) {
			const r = rel ? rel + "/" + e.name : e.name;
			if (SKIP.test(r)) continue;
			if (e.isDirectory()) walk(r);
			else if (e.isFile() && CODE_EXT.test(e.name)) out.push(r);
		}
	};
	for (const d of CODE_DIRS) walk(d);
	return out;
}

module.exports = { ROOT, MANIFEST, CODE_DIRS, SKIP, hashFile, walkCode };
