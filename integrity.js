"use strict";
/**
 * Збирає integrity.json — відбитки (sha256) усіх файлів системи для перевірки цілісності
 * (Налаштування → Стан системи → Цілісність, controllers/common/integrity.js).
 *
 *   node integrity.js            — зібрати integrity.json заново; запускати останнім, перед комітом
 *   node integrity.js --check    — нічого не записувати, лише порівняти файли з наявним integrity.json
 *                                  (код виходу 1, якщо є розбіжності)
 *   node integrity.js 0.0.0.9    — вказати версію вручну; без неї береться найновіший файл змін X.X.X.X.md
 *
 * Що входить і як рахується відбиток — helpers/integrity-files.js. Список файлів — із git: ті, що вже в ньому,
 * і нові, ще не додані. Нові друкуються окремо, щоб зайвий файл не потрапив у випуск непомітно.
 * Без git — усі файли теки системи.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { ROOT, MANIFEST, CODE_DIRS, SKIP, hashFile } = require("./helpers/integrity-files");

/** Файли редакторів, секрети, архіви: до системи не належать, навіть якщо лежать у її теці */
const LOCAL = /(^|\/)(\.[^/]+|Thumbs\.db|desktop\.ini)(\/|$)|\.(zip|rar|7z|arj|gz|bak|orig|rej|swp|tmp|pid)$/i;
const isSystem = (rel) => !SKIP.test(rel) && !LOCAL.test(rel);

const git = (...args) => execFileSync("git", ["-C", ROOT, ...args, "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean);

function walk(rel = "", out = []) {
	for (const e of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
		const r = rel ? `${rel}/${e.name}` : e.name;
		if (!isSystem(r)) continue;
		if (e.isDirectory()) walk(r, out);
		else if (e.isFile()) out.push(r);
	}
	return out;
}

/** Файли системи і ті з них, яких ще немає в git */
function collect() {
	let list;
	let fresh = [];
	try {
		// Тека системи має бути коренем репозиторію: інакше git перелічив би чужі файли
		const top = execFileSync("git", ["-C", ROOT, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		if (fs.realpathSync(top) !== fs.realpathSync(ROOT)) throw new Error("not a repository root");
		fresh = git("ls-files", "--others", "--exclude-standard").filter(isSystem);
		list = [...git("ls-files", "--cached"), ...fresh].filter(isSystem);
	} catch {
		list = walk();
		fresh = [];
	}
	const exists = (rel) => fs.existsSync(path.join(ROOT, rel)) && fs.statSync(path.join(ROOT, rel)).isFile();
	// Порядок за кодами символів: той самий на кожному комп'ютері, у git видно лише справжні зміни
	return { files: [...new Set(list)].filter(exists).sort(), fresh: fresh.sort() };
}

const VERSION = /^\d+(\.\d+){1,3}$/;
function version(arg) {
	if (arg) return arg;
	const parts = (v) => v.split(".").map(Number);
	const newest = fs
		.readdirSync(ROOT)
		.map((f) => (/^(\d+(?:\.\d+){1,3})\.md$/.exec(f) || [])[1])
		.filter(Boolean)
		.sort((a, b) => {
			const [x, y] = [parts(a), parts(b)];
			for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
			return 0;
		})
		.pop();
	return newest || JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
}

function readManifest() {
	try {
		return JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
	} catch {
		return null;
	}
}

function diff(before, after) {
	const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
	return {
		added: Object.keys(after).filter((f) => !has(before, f)),
		changed: Object.keys(after).filter((f) => has(before, f) && before[f] !== after[f]),
		removed: Object.keys(before).filter((f) => !has(after, f)),
	};
}

const print = (title, list, limit = 30) => {
	if (!list.length) return;
	console.log(`\n${title}: ${list.length}`);
	list.slice(0, limit).forEach((f) => console.log(`  ${f}`));
	if (list.length > limit) console.log(`  … ще ${list.length - limit}`);
};

function main(argv) {
	const check = argv.includes("--check");
	const rest = argv.filter((a) => a !== "--check");
	if (rest.length > 1 || (rest[0] && !VERSION.test(rest[0]))) {
		console.error("Використання: node integrity.js [--check] [версія, наприклад 0.0.0.9]");
		return 2;
	}
	const { files, fresh } = collect();
	const hashes = {};
	for (const f of files) hashes[f] = hashFile(path.join(ROOT, f));
	const old = readManifest();
	const d = diff((old && old.files) || {}, hashes);

	if (check) {
		if (!old) {
			console.error("integrity.json немає або він пошкоджений. Зберіть його: node integrity.js");
			return 1;
		}
		print("Змінено", d.changed);
		print("Немає в integrity.json", d.added);
		print("Відсутні на диску", d.removed);
		const n = d.changed.length + d.added.length + d.removed.length;
		console.log(n ? `\nРозбіжностей: ${n}. Зібрати заново: node integrity.js` : `Усе збігається: ${files.length} файлів, версія ${old.version}.`);
		return n ? 1 : 0;
	}

	const v = version(rest[0]);
	const body = { version: v, generated_at: new Date().toISOString(), algorithm: "sha256", line_endings: "lf", code_dirs: CODE_DIRS, files: hashes };
	// Через тимчасовий файл: обірваний запис не лишить систему з половиною списку
	const tmp = `${MANIFEST}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(body, null, "\t")}\n`);
	fs.renameSync(tmp, MANIFEST);
	print("Нові файли, яких ще немає в git (перевірте, чи всі потрібні)", fresh);
	console.log(`\nintegrity.json зібрано: версія ${v}, файлів ${files.length} (додано ${d.added.length}, змінено ${d.changed.length}, прибрано ${d.removed.length}).`);
	return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { collect, version, diff };
