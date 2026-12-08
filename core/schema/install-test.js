"use strict";

/**
 * Автоматична перевірка установки й оновлення бази: npm run test:install
 *
 * 1. Без бази (завжди): database.sql розбирається повністю, усі FK і індекси посилаються на наявні таблиці й колонки,
 *    довідники пишуть у відомі таблиці, назви файлів migrations/ правильні, міграції .js завантажуються.
 * 2. З MySQL (якщо не --static): у тимчасовій базі gc_test_… запускається справжній node ensure-env.js --db і перевіряється
 *    установка з нуля, повторний запуск, оновлення пошкодженої схеми, версійні міграції (вдала, .post, з помилкою),
 *    небезпечна відмінність (strict зупиняє, warn запускає). Наприкінці тимчасова база видаляється (--keep — лишити).
 *
 * Доступ: TEST_DB_HOST, TEST_DB_PORT, TEST_DB_USER, TEST_DB_PASSWORD; без них — DB_HOST / DB_PORT / DB_USER / DB_PASSWORD з .env.
 * Користувачу потрібне право CREATE / DROP DATABASE. Немає — TEST_DB_NAME=наявна база: тест працює в ній з випадковим префіксом
 * і видаляє лише свої таблиці.
 *
 * Код виходу: 0 — усе пройшло, 1 — є помилки, 2 — немає доступу до MySQL.
 */
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const S = require("./schema");
const { listMigrations } = require("./migrate");

const ROOT = path.join(__dirname, "..", "..");
const SQL_PATH = path.join(ROOT, "database.sql");
const ENSURE = path.join(ROOT, "ensure-env.js");
const args = new Set(process.argv.slice(2));

const COLOR = !("NO_COLOR" in process.env) && !!process.stdout.isTTY;
const paint = (code) => (s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = { bold: paint(1), dim: paint(90), red: paint(31), green: paint(32), yellow: paint(33) };

let failures = 0;
function check(name, cond, detail) {
	if (cond) process.stdout.write(`${c.green("✔")} ${name}\n`);
	else {
		failures++;
		process.stdout.write(`${c.red("✖")} ${name}${detail ? "\n  " + c.yellow(String(detail).trim().split("\n").slice(0, 12).join("\n  ")) : ""}\n`);
	}
	return !!cond;
}
const section = (title) => process.stdout.write(`\n${c.bold(title)}\n`);

/* ─── 1. Без бази ─── */

function staticChecks() {
	section("database.sql and migrations/");
	const text = fs.readFileSync(SQL_PATH, "utf8");
	const src = S.sqlPrefix(text);
	const sql = S.withPrefix(text, src, "t_");
	const schema = S.parseSchema(sql);
	const statements = S.splitStatements(sql);
	const creates = statements.filter((s) => /^CREATE TABLE/i.test(s));
	const inserts = statements.filter((s) => S.insertTable(s));
	const other = statements.filter((s) => !/^CREATE TABLE/i.test(s) && !S.insertTable(s) && !/^SET\b/i.test(s));

	check(`prefix in header: ${src}`, text.includes("`" + src));
	check(`${schema.size} tables parsed`, schema.size > 0 && schema.size === creates.length, `CREATE TABLE statements: ${creates.length}, parsed: ${schema.size}`);
	const lost = inserts.filter((s) => !schema.has(S.insertTable(s)));
	check(`${inserts.length} dictionary statements write into known tables`, !lost.length, lost.map((s) => s.slice(0, 80)).join("\n"));
	check("no statements other than CREATE TABLE, INSERT and SET", !other.length, other.map((s) => s.slice(0, 80)).join("\n"));

	const bad = [];
	let fk = 0;
	let idx = 0;
	for (const [t, def] of schema) {
		if (!/ENGINE=InnoDB/i.test(def.create)) bad.push(`${t}: not InnoDB`);
		if (!/CHARSET=utf8mb4/i.test(def.create)) bad.push(`${t}: not utf8mb4`);
		if (!def.indexes.has("PRIMARY")) bad.push(`${t}: no primary key`);
		for (const [i, e] of def.indexes) {
			idx++;
			for (const col of e.cols.split(",")) if (!def.columns.has(col.replace(/\(\d+\)$/, ""))) bad.push(`index ${t}.${i}: no column ${col}`);
		}
		for (const [f, e] of def.fks) {
			fk++;
			const ref = schema.get(e.ref);
			if (!ref) {
				bad.push(`foreign key ${t}.${f}: no table ${e.ref}`);
				continue;
			}
			const cols = e.cols.split(",");
			const refCols = e.refCols.split(",");
			refCols.forEach((col, k) => {
				const a = def.columns.get(cols[k]);
				const b = ref.columns.get(col);
				if (!a || !b) bad.push(`foreign key ${t}.${f}: no column ${!a ? cols[k] : e.ref + "." + col}`);
				else if (a.type.replace(/^(\w+)\(\d+\)/, "$1") !== b.type.replace(/^(\w+)\(\d+\)/, "$1") && !/char/.test(a.type)) bad.push(`foreign key ${t}.${f}: ${a.type} → ${b.type}`);
			});
		}
	}
	check(`${idx} indexes and ${fk} foreign keys point to existing columns`, !bad.length, bad.join("\n"));

	const dir = path.join(ROOT, "migrations");
	const { files, bad: badNames } = listMigrations(dir);
	check(`migrations/: ${files.length} files, names NNNN-description.sql | .js`, !badNames.length, badNames.join("\n"));
	const nums = files.map((m) => m.name.split(/[-_]/)[0]);
	const dup = nums.filter((x, i) => nums.indexOf(x) !== i);
	check("migration numbers are unique", !dup.length, dup.join(", "));
	const broken = [];
	for (const m of files.filter((x) => x.kind === "js")) {
		try {
			const mod = require(m.file);
			if (typeof mod !== "function" && !(mod && typeof mod.up === "function")) broken.push(`${m.name}: module.exports must be an async function or { up }`);
		} catch (e) {
			broken.push(`${m.name}: ${e.message}`);
		}
	}
	check("migrations .js load", !broken.length, broken.join("\n"));
	return schema;
}

/* ─── 2. З MySQL ─── */

function loadEnv() {
	const file = path.join(ROOT, ".env");
	if (fs.existsSync(file)) process.loadEnvFile(file);
	const e = process.env;
	return {
		host: e.TEST_DB_HOST || e.DB_HOST || "127.0.0.1",
		port: Number(e.TEST_DB_PORT || e.DB_PORT || 3306),
		user: e.TEST_DB_USER || e.DB_USER,
		password: e.TEST_DB_PASSWORD !== undefined ? e.TEST_DB_PASSWORD : e.DB_PASSWORD,
		database: e.TEST_DB_NAME || "",
	};
}

async function liveChecks() {
	const mysql = require("mysql2/promise");
	const cfg = loadEnv();
	if (!cfg.user || cfg.user === "__REQUIRED__") {
		process.stdout.write(`\n${c.yellow("!")} MySQL checks skipped: set TEST_DB_USER / TEST_DB_PASSWORD or DB_USER / DB_PASSWORD in .env\n`);
		return 2;
	}
	const socket = String(cfg.host).startsWith("/");
	const base = { ...(socket ? { socketPath: cfg.host } : { host: cfg.host, port: cfg.port }), user: cfg.user, password: cfg.password, charset: "utf8mb4", multipleStatements: true };
	let admin;
	try {
		admin = await mysql.createConnection(base);
	} catch (e) {
		process.stdout.write(`\n${c.red("✖")} MySQL: ${e.code || ""} ${e.message}\n`);
		return 2;
	}

	const P = "t" + crypto.randomBytes(3).toString("hex") + "_";
	let dbName = cfg.database;
	let ownDb = false;
	if (!dbName) {
		dbName = "gc_test_" + crypto.randomBytes(4).toString("hex");
		try {
			await admin.query(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
			ownDb = true;
		} catch (e) {
			await admin.end();
			process.stdout.write(`\n${c.red("✖")} CREATE DATABASE: ${e.code || ""} ${e.message}\n  ${c.yellow("Grant CREATE / DROP to the test user or set TEST_DB_NAME to an existing database")}\n`);
			return 2;
		}
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gc-install-"));
	const migDir = path.join(tmp, "migrations");
	fs.mkdirSync(migDir);
	const conn = await mysql.createConnection({ ...base, database: dbName });
	const expected = S.parseSchema(S.withPrefix(fs.readFileSync(SQL_PATH, "utf8"), S.sqlPrefix(fs.readFileSync(SQL_PATH, "utf8")), P));
	const T = (name) => "`" + P + name + "`";
	const one = async (sql, p) => (await conn.query(sql, p))[0][0];

	const run = (extra) => {
		const env = {
			...process.env,
			DB_HOST: cfg.host,
			DB_PORT: String(cfg.port),
			DB_USER: cfg.user,
			DB_PASSWORD: cfg.password || "",
			DB_NAME: dbName,
			DB_PREFIX: P,
			ADMIN_EMAIL: "install-test@example.com",
			SCHEMA_CHECK: "strict",
			SCHEMA_SYNC: "auto",
			LOG_DIR: tmp,
			GC_MIGRATIONS_DIR: migDir,
			NO_COLOR: "1",
			...extra,
		};
		delete env.FORCE_COLOR;
		const r = spawnSync(process.execPath, [ENSURE, "--db"], { env, encoding: "utf8", timeout: 600000 });
		return { status: r.status, out: (r.stdout || "") + (r.stderr || "") };
	};
	const schemaClean = async () => {
		const r = await S.compareSchema(conn, P, expected);
		return { ok: !r.errors.length, detail: r.errors.slice(0, 10).join("\n") };
	};

	process.stdout.write(c.dim(`\nMySQL ${cfg.host} · database ${dbName} · prefix ${P}\n`));
	try {
		section("Installation from scratch");
		let r = run();
		check("ensure-env.js --db exits with 0", r.status === 0, r.out);
		check("database.sql installed, administrator password printed", /Database installed/.test(r.out) && /Password:/.test(r.out), r.out);
		const [[{ n }]] = await conn.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LEFT(TABLE_NAME, CHAR_LENGTH(?)) = ?", [P, P]);
		// Журнал міграцій може вже бути в database.sql (дамп із робочої бази) — тоді він не додається окремо
		const journalIn = [...expected.keys()].some((k) => /schema_migrations$/.test(String(k)));
		check(`${expected.size} tables + migration journal`, Number(n) === expected.size + (journalIn ? 0 : 1), `tables: ${n}`);
		const admin1 = await one(`SELECT COUNT(*) AS n FROM ${T("users")} u JOIN ${T("users_to_groups")} g ON g.id_user = u.id AND g.id_group = 1 WHERE u.email = ?`, ["install-test@example.com"]);
		check("administrator in group 1", Number(admin1.n) === 1);
		const j = await one(`SELECT COUNT(*) AS n FROM ${T("schema_migrations")} WHERE name = '@database.sql'`);
		check("migration journal records database.sql", Number(j.n) === 1);
		let s = await schemaClean();
		check("schema matches database.sql", s.ok, s.detail);

		section("Second start");
		r = run();
		check("exits with 0, schema matches, nothing upgraded", r.status === 0 && /Schema · matches/.test(r.out) && !/Database upgraded/.test(r.out), r.out);

		section("Upgrade of an older database");
		// Пошкодження, які оновлення має виправити саме: таблиця, колонка, індекс, FK, звужений тип, права Адміністратора
		const referenced = new Set();
		for (const def of expected.values()) for (const e of def.fks.values()) referenced.add(e.ref);
		const fkCols = (def) => new Set([...def.fks.values()].flatMap((e) => e.cols.split(",")));
		const idxCols = (def) => new Set([...def.indexes.values()].flatMap((e) => e.cols.split(",").map((x) => x.replace(/\(\d+\)$/, ""))));
		const plain = [...expected].filter(([t, d]) => !referenced.has(t) && !d.fks.size && !d.inserts.length && !/PARTITION/i.test(d.create));
		const damage = [];

		const tDrop = plain[0];
		if (tDrop) {
			await conn.query(`DROP TABLE \`${tDrop[0]}\``);
			damage.push(`table ${tDrop[0]}`);
		}
		const colPick = plain.slice(1).find(([, d]) => d.order.length > 2 && d.order.slice(1).some((x) => !idxCols(d).has(x) && !/GENERATED|AUTO_INCREMENT/i.test(d.columns.get(x).raw)));
		let colName = null;
		if (colPick) {
			colName = colPick[1].order.slice(1).find((x) => !idxCols(colPick[1]).has(x) && !/GENERATED|AUTO_INCREMENT/i.test(colPick[1].columns.get(x).raw));
			await conn.query(`ALTER TABLE \`${colPick[0]}\` DROP COLUMN \`${colName}\``);
			damage.push(`column ${colPick[0]}.${colName}`);
		}
		const idxPick = [...expected].find(([t, d]) => t !== (tDrop && tDrop[0]) && [...d.indexes].some(([i, e]) => i !== "PRIMARY" && !e.unique && !e.cols.split(",").some((x) => fkCols(d).has(x.replace(/\(\d+\)$/, ""))) && !/FULLTEXT|SPATIAL/i.test(e.raw)));
		if (idxPick) {
			const [i] = [...idxPick[1].indexes].find(([k, e]) => k !== "PRIMARY" && !e.unique && !e.cols.split(",").some((x) => fkCols(idxPick[1]).has(x.replace(/\(\d+\)$/, ""))) && !/FULLTEXT|SPATIAL/i.test(e.raw));
			await conn.query(`ALTER TABLE \`${idxPick[0]}\` DROP INDEX \`${i}\``);
			damage.push(`index ${idxPick[0]}.${i}`);
		}
		const fkPick = [...expected].find(([, d]) => d.fks.size);
		if (fkPick) {
			const [f] = [...fkPick[1].fks][0];
			await conn.query(`ALTER TABLE \`${fkPick[0]}\` DROP FOREIGN KEY \`${f}\``);
			damage.push(`foreign key ${fkPick[0]}.${f}`);
		}
		const narrowPick = plain.slice(1).find(([t, d]) => (!colPick || t !== colPick[0]) && d.order.some((x) => /^varchar\((\d+)\)$/.test(d.columns.get(x).type) && Number(/\d+/.exec(d.columns.get(x).type)[0]) >= 32 && !idxCols(d).has(x)));
		if (narrowPick) {
			const col = narrowPick[1].order.find((x) => /^varchar\((\d+)\)$/.test(narrowPick[1].columns.get(x).type) && Number(/\d+/.exec(narrowPick[1].columns.get(x).type)[0]) >= 32 && !idxCols(narrowPick[1]).has(x));
			const raw = narrowPick[1].columns.get(col).raw.replace(/varchar\(\d+\)/, "varchar(16)");
			await conn.query(`ALTER TABLE \`${narrowPick[0]}\` MODIFY COLUMN ${raw}`);
			damage.push(`type ${narrowPick[0]}.${col} varchar(16)`);
		}
		const page = await one(`SELECT MAX(id_page) AS id FROM ${T("users_groups_permissions")} WHERE id_group = 1`);
		await conn.query(`DELETE FROM ${T("users_groups_permissions")} WHERE id_group = 1 AND id_page = ?`, [page.id]);
		await conn.query(`UPDATE ${T("schema_migrations")} SET checksum = 'old' WHERE name = '@database.sql'`);
		damage.push(`administrator rights on page ${page.id}`);
		process.stdout.write(c.dim("  damaged: " + damage.join(", ") + "\n"));

		r = run();
		check("exits with 0 and reports the upgrade", r.status === 0 && /Database upgraded/.test(r.out), r.out);
		s = await schemaClean();
		check("schema matches database.sql again", s.ok, s.detail);
		const right = await one(`SELECT COUNT(*) AS n FROM ${T("users_groups_permissions")} WHERE id_group = 1 AND id_page = ? AND can_view = 1`, [page.id]);
		check("administrator rights restored", Number(right.n) === 1);
		check("changes written to logs/schema-upgrade.log", fs.existsSync(path.join(tmp, "schema-upgrade.log")));
		r = run();
		check("next start has nothing to upgrade", r.status === 0 && !/Database upgraded/.test(r.out) && /Schema · matches/.test(r.out), r.out);

		section("Versioned migrations");
		fs.writeFileSync(path.join(migDir, "0001-test-table.sql"), "CREATE TABLE `prefix_zz_install_test` (`id` int unsigned NOT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB;\nINSERT INTO `prefix_zz_install_test` (`id`) VALUES (1), (2);\n");
		fs.writeFileSync(
			path.join(migDir, "0002-test-column.post.js"),
			'"use strict";\nmodule.exports = async ({ query, table, hasColumn }) => {\n\tif (!(await hasColumn("zz_install_test", "note"))) await query(`ALTER TABLE ${table("zz_install_test")} ADD COLUMN note varchar(32) NULL`);\n\tawait query(`UPDATE ${table("zz_install_test")} SET note = ?`, ["ok"]);\n};\n'
		);
		r = run();
		check("2 migrations applied", r.status === 0 && /2 migrations/.test(r.out), r.out);
		const z = await one(`SELECT COUNT(*) AS n FROM ${T("zz_install_test")} WHERE note = 'ok'`);
		check(".sql with prefix_ and .post.js both ran", Number(z.n) === 2);
		r = run();
		check("applied migrations are not repeated", r.status === 0 && !/Database upgraded/.test(r.out), r.out);

		fs.writeFileSync(path.join(migDir, "0003-broken.sql"), "ALTER TABLE `prefix_zz_install_test` ADD COLUMN `bad` no_such_type;\n");
		r = run();
		check("broken migration stops the start with code 78 and names the file", r.status === 78 && /0003-broken\.sql/.test(r.out), r.out);
		const b = await one(`SELECT COUNT(*) AS n FROM ${T("schema_migrations")} WHERE name = '0003-broken.sql'`);
		check("broken migration is not recorded", Number(b.n) === 0);
		fs.writeFileSync(path.join(migDir, "0003-broken.sql"), "ALTER TABLE `prefix_zz_install_test` ADD COLUMN `fixed` tinyint NULL;\n");
		r = run();
		check("after the fix it runs once", r.status === 0 && /1 migration\b/.test(r.out), r.out);

		section("Difference that needs a migration");
		const nn = [...expected].find(([t, d]) => !referenced.has(t) && d.order.some((x) => !d.columns.get(x).nullable && !idxCols(d).has(x) && !/GENERATED|AUTO_INCREMENT/i.test(d.columns.get(x).raw)));
		if (nn) {
			const col = nn[1].order.find((x) => !nn[1].columns.get(x).nullable && !idxCols(nn[1]).has(x) && !/GENERATED|AUTO_INCREMENT/i.test(nn[1].columns.get(x).raw));
			const def = nn[1].columns.get(col);
			await conn.query(`ALTER TABLE \`${nn[0]}\` MODIFY COLUMN ${def.raw.replace(/\bNOT NULL\b/i, "NULL")}`);
			r = run();
			check(`NULL → NOT NULL (${nn[0]}.${col}) is not changed automatically: strict stops with 78`, r.status === 78 && /differences from database\.sql/.test(r.out), r.out);
			r = run({ SCHEMA_CHECK: "warn" });
			check("SCHEMA_CHECK=warn starts anyway", r.status === 0, r.out);
			await conn.query(`ALTER TABLE \`${nn[0]}\` MODIFY COLUMN ${def.raw}`);
		}
	} finally {
		await conn.end().catch(() => {});
		if (args.has("--keep")) process.stdout.write(c.dim(`\nKept: database ${dbName}, prefix ${P}, files ${tmp}\n`));
		else {
			if (ownDb) await admin.query(`DROP DATABASE \`${dbName}\``).catch(() => {});
			else {
				const [rows] = await admin.query("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND LEFT(TABLE_NAME, CHAR_LENGTH(?)) = ?", [dbName, P, P]);
				if (rows.length) await admin.query(`SET FOREIGN_KEY_CHECKS = 0; DROP TABLE ${rows.map((x) => `\`${dbName}\`.\`${x.t}\``).join(", ")}; SET FOREIGN_KEY_CHECKS = 1`).catch(() => {});
			}
			fs.rmSync(tmp, { recursive: true, force: true });
		}
		await admin.end().catch(() => {});
	}
	return 0;
}

(async () => {
	const t = Date.now();
	process.stdout.write(c.bold("Growth Contour · installation test") + "\n");
	staticChecks();
	let code = 0;
	if (!args.has("--static")) code = await liveChecks();
	const secs = ((Date.now() - t) / 1000).toFixed(1);
	if (failures) process.stdout.write(`\n${c.red(c.bold(failures + (failures === 1 ? " check failed" : " checks failed")))} · ${secs} s\n`);
	else process.stdout.write(`\n${c.green(c.bold(code === 2 || args.has("--static") ? "Static checks passed (MySQL not checked)" : "All checks passed"))} · ${secs} s\n`);
	process.exit(failures ? 1 : code);
})().catch((e) => {
	process.stdout.write(`${c.red("✖")} ${e.stack || e.message}\n`);
	process.exit(1);
});