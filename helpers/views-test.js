/**
 * Правила вигляду, спільні для всіх сторінок системи й модулів:
 *   - вікно закривається натисканням поза ним (жодного backdrop="static");
 *   - кожен прапорець (checkbox) має клас rounded-0.
 * Тест читає всі шаблони й скрипти сторінок, тож порушення видно до випуску версії.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const DIRS = ["views", "modules", "assets/js"];

function files(dir, out = []) {
	for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
		const p = `${dir}/${e.name}`;
		if (e.isDirectory()) {
			if (e.name !== "node_modules") files(p, out);
		} else if (/\.(ejs|js|html)$/.test(e.name) && !/\.min\.js$/.test(e.name)) out.push(p);
	}
	return out;
}

const SOURCES = DIRS.flatMap((d) => files(d)).map((p) => ({ p, s: fs.readFileSync(path.join(ROOT, p), "utf8") }));
const at = (s, i) => s.slice(0, i).split("\n").length;

test("вікна закриваються натисканням поза ними", () => {
	const bad = [];
	for (const { p, s } of SOURCES) for (const m of s.matchAll(/data-bs-backdrop=\\?["'](?:static|false)|\bbackdrop\s*:\s*(?:["']static|false)/g)) bad.push(`${p}:${at(s, m.index)}`);
	assert.deepEqual(bad, []);
});

test("кожен прапорець має rounded-0", () => {
	const bad = [];
	for (const { p, s } of SOURCES)
		for (const m of s.matchAll(/\bform-check-input\b/g)) {
			const from = s.lastIndexOf("<input", m.index);
			if (from < 0 || m.index - from > 400) continue; // стилі, пошук за класом
			const tag = s.slice(from, m.index + 400);
			const type = (tag.match(/type=\\?["'](checkbox|radio)/) || [])[1];
			if (type === "checkbox" && !/rounded-0/.test(s.slice(m.index - 60, m.index + 60))) bad.push(`${p}:${at(s, m.index)}`);
		}
	assert.deepEqual(bad, []);
});
