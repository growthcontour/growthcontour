"use strict";

/**
 * Схема database.sql: розбір на інструкції й таблиці, читання стану бази, порівняння.
 * Використовують ensure-env.js (перевірка при запуску), core/schema/migrate.js (оновлення) і core/schema/install-test.js.
 * Модуль без залежностей від решти системи — працює до завантаження конфігурації.
 */

/** Рядок без вмісту лапок — для пошуку ключових слів поза рядками й коментарями */
const unquote = (x) => x.replace(/'(?:[^'\\]|\\.|'')*'/g, "''");

/** Тип колонки: до першого пробілу поза дужками й лапками, + unsigned / zerofill */
function colType(rest) {
	let depth = 0;
	let q = false;
	let i = 0;
	for (; i < rest.length; i++) {
		const ch = rest[i];
		if (q) {
			if (ch === "'" && rest[i + 1] === "'") i++;
			else if (ch === "'") q = false;
		} else if (ch === "'") q = true;
		else if (ch === "(") depth++;
		else if (ch === ")") depth--;
		else if (ch === " " && depth === 0) break;
	}
	let type = rest.slice(0, i);
	const tail = rest.slice(i);
	const m = /^((?:\s+(?:unsigned|zerofill))+)/i.exec(tail);
	if (m) type += m[1].replace(/\s+/g, " ");
	return { type, after: tail.slice(m ? m[1].length : 0) };
}

/** Значення DEFAULT: рядок у лапках, вираз у дужках або слово; null — немає / NULL */
function colDefault(after) {
	const i = unquote(after).search(/\bDEFAULT\b/i);
	if (i < 0) return null;
	const v = after.slice(i + 7).trimStart();
	if (v[0] === "'") {
		let out = "";
		for (let j = 1; j < v.length; j++) {
			if (v[j] === "'" && v[j + 1] === "'") {
				out += "'";
				j++;
			} else if (v[j] === "'") break;
			else if (v[j] === "\\" && j + 1 < v.length) out += v[++j];
			else out += v[j];
		}
		return out;
	}
	if (v[0] === "(") return "(expr)";
	const w = /^[^\s,]+/.exec(v)[0];
	return /^null$/i.test(w) ? null : w.replace(/\(\)$/, "");
}

const normType = (t) =>
	String(t)
		.toLowerCase()
		.replace(/\b(tinyint|smallint|mediumint|int|bigint)\(\d+\)/g, (m, b) => (m === "tinyint(1)" ? m : b))
		.replace(/\s+/g, " ")
		.trim();

const keyCols = (inner) =>
	inner
		.split(/,(?![^(]*\))/)
		.map((x) => x.trim().replace(/^`|`$/g, "").replace(/`\((\d+)\)$/, "($1)").replace(/` (ASC|DESC)$/i, ""))
		.join(",");

/**
 * SQL-файл → окремі інструкції (без кінцевої ";"). Враховує рядки в '…' і "…", `…`, коментарі -- і # (пропускаються),
 * /* … *\/ (пропускаються, крім /*! … *\/ — вони частина інструкції).
 */
function splitStatements(sql) {
	const out = [];
	let cur = "";
	let i = 0;
	const n = sql.length;
	while (i < n) {
		const ch = sql[i];
		if (ch === "'" || ch === '"' || ch === "`") {
			let j = i + 1;
			while (j < n) {
				if (sql[j] === "\\" && ch !== "`") j += 2;
				else if (sql[j] === ch && sql[j + 1] === ch) j += 2;
				else if (sql[j] === ch) break;
				else j++;
			}
			cur += sql.slice(i, j + 1);
			i = j + 1;
		} else if ((ch === "-" && sql[i + 1] === "-" && /\s/.test(sql[i + 2] || " ")) || ch === "#") {
			const e = sql.indexOf("\n", i);
			i = e < 0 ? n : e + 1;
			cur += "\n";
		} else if (ch === "/" && sql[i + 1] === "*") {
			const e = sql.indexOf("*/", i + 2);
			const end = e < 0 ? n : e + 2;
			if (sql[i + 2] === "!") cur += sql.slice(i, end);
			i = end;
		} else if (ch === ";") {
			if (cur.trim()) out.push(cur.trim());
			cur = "";
			i++;
		} else {
			cur += ch;
			i++;
		}
	}
	if (cur.trim()) out.push(cur.trim());
	return out;
}

/** Таблиця, у яку пише інструкція INSERT / REPLACE (перша назва після INTO) */
const insertTable = (st) => {
	const m = /^(?:INSERT|REPLACE)\b[^`]*?\bINTO\s+`([^`]+)`/i.exec(st);
	return m ? m[1] : null;
};

/**
 * database.sql → Map таблиця → { create, order: [колонки], columns, indexes, fks, inserts: [інструкції] }.
 * columns: { type, nullable, def, raw }, indexes: { unique, cols, raw }, fks: { cols, ref, refCols, raw };
 * raw — рядок визначення без коми (для ALTER TABLE … ADD / MODIFY).
 */
function parseSchema(sql) {
	const out = new Map();
	const re = /^CREATE TABLE (?:IF NOT EXISTS )?`([^`]+)` \(\n([\s\S]*?)\n\)[^;]*;/gm;
	let m;
	while ((m = re.exec(sql))) {
		const t = { create: m[0].replace(/;$/, ""), order: [], columns: new Map(), indexes: new Map(), fks: new Map(), inserts: [] };
		for (const rawLine of m[2].split("\n")) {
			const line = rawLine.trim().replace(/\s*,$/, "");
			let x;
			if ((x = /^`((?:[^`]|``)+)`\s+(.+)$/.exec(line))) {
				const name = x[1].replace(/``/g, "`");
				const { type, after } = colType(x[2]);
				t.order.push(name);
				t.columns.set(name, { type: normType(type), nullable: !/\bNOT NULL\b/i.test(unquote(after)), def: colDefault(after), raw: line });
			} else if ((x = /^PRIMARY KEY \((.+)\)/i.exec(line))) {
				t.indexes.set("PRIMARY", { unique: true, cols: keyCols(x[1]), raw: line });
			} else if ((x = /^(UNIQUE |FULLTEXT |SPATIAL )?KEY `([^`]+)` \((.+?)\)(?:\s|$|\/\*)/i.exec(line))) {
				t.indexes.set(x[2], { unique: /^UNIQUE/i.test(x[1] || ""), cols: keyCols(x[3]), raw: line });
			} else if ((x = /^CONSTRAINT `([^`]+)` FOREIGN KEY \((.+?)\) REFERENCES `([^`]+)` \((.+?)\)/i.exec(line))) {
				t.fks.set(x[1], { cols: keyCols(x[2]), ref: x[3], refCols: keyCols(x[4]), raw: line });
			}
		}
		out.set(m[1], t);
	}
	if (out.size) {
		for (const st of splitStatements(sql)) {
			const name = insertTable(st);
			if (name && out.has(name)) out.get(name).inserts.push(st);
		}
	}
	return out;
}

/** Стан бази для таблиць із префіксом P: колонки (у порядку), індекси, FK — трьома запитами до information_schema */
async function readDb(conn, P) {
	const where = "TABLE_SCHEMA = DATABASE() AND LEFT(TABLE_NAME, CHAR_LENGTH(?)) = ?";
	const [cols] = await conn.query(
		`SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS type, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, EXTRA AS e FROM information_schema.COLUMNS WHERE ${where} ORDER BY TABLE_NAME, ORDINAL_POSITION`,
		[P, P]
	);
	const [idx] = await conn.query(
		`SELECT TABLE_NAME AS t, INDEX_NAME AS i, NON_UNIQUE AS nu, COLUMN_NAME AS c, SUB_PART AS sp FROM information_schema.STATISTICS WHERE ${where} ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
		[P, P]
	);
	const [fks] = await conn.query(
		`SELECT k.TABLE_NAME AS t, k.CONSTRAINT_NAME AS f, k.COLUMN_NAME AS c, k.REFERENCED_TABLE_NAME AS rt, k.REFERENCED_COLUMN_NAME AS rc
		   FROM information_schema.KEY_COLUMN_USAGE k
		  WHERE k.TABLE_SCHEMA = DATABASE() AND LEFT(k.TABLE_NAME, CHAR_LENGTH(?)) = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
		  ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
		[P, P]
	);

	const columns = new Map();
	for (const r of cols) {
		if (!columns.has(r.t)) columns.set(r.t, new Map());
		columns.get(r.t).set(r.c, { type: normType(r.type), nullable: r.n === "YES", def: r.d === null || r.d === undefined ? null : String(r.d), expr: /DEFAULT_GENERATED/i.test(r.e || "") });
	}
	const indexes = new Map();
	for (const r of idx) {
		const k = r.t + "." + r.i;
		const cur = indexes.get(k) || { unique: Number(r.nu) === 0, cols: [] };
		cur.cols.push(r.c + (r.sp ? "(" + r.sp + ")" : ""));
		indexes.set(k, cur);
	}
	const foreign = new Map();
	for (const r of fks) {
		const k = r.t + "." + r.f;
		const cur = foreign.get(k) || { ref: r.rt, cols: [], refCols: [] };
		cur.cols.push(r.c);
		cur.refCols.push(r.rc);
		foreign.set(k, cur);
	}
	return { columns, indexes, foreign };
}

/**
 * Порівняння бази з database.sql. Зайве в базі (таблиці модулів, власні колонки) не помилка.
 * errors — бракує таблиць / колонок / індексів / FK, інший тип або NULL колонки; warnings — інший DEFAULT, склад індексу, ціль FK.
 */
async function compareSchema(conn, P, expected) {
	const db = await readDb(conn, P);
	const errors = [];
	const warnings = [];
	for (const [t, def] of expected) {
		const have = db.columns.get(t);
		if (!have) {
			errors.push(`table ${t} is missing`);
			continue;
		}
		for (const [c, e] of def.columns) {
			const h = have.get(c);
			if (!h) {
				errors.push(`column ${t}.${c} is missing`);
				continue;
			}
			if (h.type !== e.type) errors.push(`column ${t}.${c}: type ${h.type}, expected ${e.type}`);
			if (h.nullable !== e.nullable) errors.push(`column ${t}.${c}: ${h.nullable ? "NULL" : "NOT NULL"}, expected ${e.nullable ? "NULL" : "NOT NULL"}`);
			// DEFAULT: вирази (DEFAULT (…)) і двійкові типи (MySQL показує їх у hex) не порівнюються; CURRENT_TIMESTAMP — у будь-якому записі
			const isTs = (v) => v !== null && /^current_timestamp/i.test(v);
			const exprDb = h.expr && !isTs(h.def);
			if (e.def !== "(expr)" && !exprDb && !/binary|blob/.test(e.type) && !(isTs(e.def) && isTs(h.def)) && String(h.def) !== String(e.def))
				warnings.push(`column ${t}.${c}: default ${h.def === null ? "NULL" : "'" + h.def + "'"}, expected ${e.def === null ? "NULL" : "'" + e.def + "'"}`);
		}
		for (const [i, e] of def.indexes) {
			const h = db.indexes.get(t + "." + i);
			if (!h) {
				errors.push(`index ${t}.${i} is missing`);
				continue;
			}
			if (h.cols.join(",") !== e.cols || h.unique !== e.unique) warnings.push(`index ${t}.${i}: ${h.unique ? "UNIQUE " : ""}(${h.cols.join(",")}), expected ${e.unique ? "UNIQUE " : ""}(${e.cols})`);
		}
		for (const [f, e] of def.fks) {
			const h = db.foreign.get(t + "." + f);
			if (!h) {
				errors.push(`foreign key ${t}.${f} is missing`);
				continue;
			}
			if (h.ref !== e.ref || h.cols.join(",") !== e.cols || h.refCols.join(",") !== e.refCols) warnings.push(`foreign key ${t}.${f}: (${h.cols.join(",")}) → ${h.ref}(${h.refCols.join(",")}), expected (${e.cols}) → ${e.ref}(${e.refCols})`);
		}
	}
	return { errors, warnings, tables: expected.size };
}

/* ─── Безпечні зміни типу (без втрати даних) ─── */

const INT_RANK = { tinyint: 1, smallint: 2, mediumint: 3, int: 4, bigint: 5 };
const TEXT_RANK = { tinytext: 1, text: 2, mediumtext: 3, longtext: 4 };
const BLOB_RANK = { tinyblob: 1, blob: 2, mediumblob: 3, longblob: 4 };

/** Значення enum('a','b') / set(…) */
function enumValues(t) {
	const m = /^(enum|set)\((.*)\)$/.exec(t);
	if (!m) return null;
	return { kind: m[1], values: [...m[2].matchAll(/'((?:[^'\\]|\\.|'')*)'/g)].map((x) => x[1]) };
}

/**
 * Чи є зміна типу from → to розширенням, при якому жодне наявне значення не обрізається і не змінюється:
 * більший цілий тип (той самий знак), довший varchar / char, varchar → text, більший text / blob,
 * decimal з не меншою кількістю цифр до й після коми, float → double, enum / set з новими значеннями в кінці.
 */
function widens(from, to) {
	from = normType(from).replace(/^tinyint\(1\)/, "tinyint");
	to = normType(to).replace(/^tinyint\(1\)/, "tinyint");
	if (from === to) return true;
	const un = (t) => / unsigned/.test(t);
	const base = (t) => t.replace(/ unsigned| zerofill/g, "").trim();
	const [bf, bt] = [base(from), base(to)];

	if (INT_RANK[bf] && INT_RANK[bt]) {
		if (un(from) === un(to)) return INT_RANK[bt] >= INT_RANK[bf];
		// unsigned → signed більшого типу вміщує всі значення
		return un(from) && !un(to) && INT_RANK[bt] > INT_RANK[bf];
	}
	let a;
	let b;
	if ((a = /^(var)?char\((\d+)\)$/.exec(bf)) && (b = /^(var)?char\((\d+)\)$/.exec(bt))) return Number(b[2]) >= Number(a[2]) && !(a[1] && !b[1]);
	if ((a = /^varbinary\((\d+)\)$/.exec(bf)) && (b = /^varbinary\((\d+)\)$/.exec(bt))) return Number(b[1]) >= Number(a[1]);
	if (/^(var)?char\(\d+\)$/.test(bf) && TEXT_RANK[bt]) return true;
	if (TEXT_RANK[bf] && TEXT_RANK[bt]) return TEXT_RANK[bt] >= TEXT_RANK[bf];
	if (BLOB_RANK[bf] && BLOB_RANK[bt]) return BLOB_RANK[bt] >= BLOB_RANK[bf];
	if ((a = /^decimal\((\d+),(\d+)\)$/.exec(bf)) && (b = /^decimal\((\d+),(\d+)\)$/.exec(bt)) && un(from) === un(to)) {
		const [p1, s1, p2, s2] = [a[1], a[2], b[1], b[2]].map(Number);
		return s2 >= s1 && p2 - s2 >= p1 - s1;
	}
	if (bf === "float" && bt === "double" && un(from) === un(to)) return true;
	const ea = enumValues(bf);
	const eb = enumValues(bt);
	if (ea && eb && ea.kind === eb.kind) return ea.values.length <= eb.values.length && ea.values.every((v, i) => eb.values[i] === v);
	return false;
}

/** Назва з префіксом database.sql (`prefix_…`) → назва з префіксом системи */
function withPrefix(sql, src, P) {
	return src === P ? sql : sql.split("`" + src).join("`" + P);
}

/** Префікс таблиць у заголовку database.sql: "table prefix: …" або "префікс таблиць: …"; "prefix_" за замовчуванням */
function sqlPrefix(sql) {
	const m = /(?:table prefix|префікс таблиць):\s*([A-Za-z0-9_]+)/i.exec(sql.slice(0, 2000));
	return m ? m[1] : "prefix_";
}

module.exports = { unquote, colType, colDefault, normType, keyCols, splitStatements, insertTable, parseSchema, readDb, compareSchema, widens, enumValues, withPrefix, sqlPrefix };