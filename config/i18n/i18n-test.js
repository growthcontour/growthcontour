"use strict";

/** Кожен файл перекладів підключено в i18n.js і він є для всіх мов. Запуск: node --test config/i18n/i18n-test.js */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "../../locales");
const listed = [...fs.readFileSync(path.join(__dirname, "i18n.js"), "utf8").matchAll(/"\.\/locales\/\{locale\}\/([^"]+)"/g)].map((m) => m[1]);
const files = (dir, base = "") => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name), `${base}${e.name}/`) : e.name.endsWith(".json") ? [base + e.name] : []));
const langs = fs.readdirSync(ROOT).filter((l) => /^[a-z]{2}$/.test(l));

test("файли перекладів підключено", () => {
	for (const lang of langs) {
		const known = new Set(listed.map((f) => f.replace("{locale}", lang)));
		assert.deepEqual(files(path.join(ROOT, lang)).filter((f) => !known.has(f)), [], lang);
	}
});
test("підключені файли є для кожної мови", () => {
	for (const lang of langs) assert.deepEqual(listed.map((f) => f.replace("{locale}", lang)).filter((f) => !fs.existsSync(path.join(ROOT, lang, f))), [], lang);
});
