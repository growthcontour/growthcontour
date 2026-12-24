"use strict";

/**
 * Файли додаткових полів (типи file, image).
 * Сховище — storage/fields/<рік>/<місяць>/ (поза публічними теками), випадкове ім'я без розширення; перевірка вмісту, перекодування
 * фото й перелік дозволених типів — спільні з чатом (controllers/chat/files.js).
 * Файл завантажується окремо, до збереження картки: поки поле не збережено, він "нічий" і за добу видаляється.
 * Таблиця <prefix>custom_fields_files: code — випадкова адреса /fields/files/<code>/, used — чи є у збереженому значенні.
 */
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const logging = require("../../logging/logging");
const chat = require("../chat/files");

const F = `\`${P}custom_fields_files\``;
const ROOT = path.join(process.cwd(), "storage", "fields");
const MAX_SIZE = 25 * 1024 * 1024;
const CODE_RE = /^[0-9a-f]{32}$/;
const httpErr = (status, message, params) => Object.assign(new Error(message), { status, params });

async function ensureTable() {
	await pool.query(`CREATE TABLE IF NOT EXISTS ${F} (
	  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
	  \`code\` char(32) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`entity\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`id_entity\` bigint unsigned NOT NULL,
	  \`id_field\` int unsigned NOT NULL,
	  \`name\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`mime\` varchar(127) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`size\` bigint unsigned NOT NULL DEFAULT '0',
	  \`path\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'відносно storage/fields',
	  \`used\` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'є у збереженому значенні поля',
	  \`id_user\` int unsigned DEFAULT NULL,
	  \`date_add\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  UNIQUE KEY \`uq_code\` (\`code\`),
	  KEY \`idx_record\` (\`entity\`,\`id_entity\`,\`id_field\`),
	  KEY \`idx_unused\` (\`used\`,\`date_add\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

const upload = multer({
	storage: multer.diskStorage({
		destination(req, file, cb) {
			const now = new Date();
			const dir = path.join(ROOT, String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, "0"));
			fsp.mkdir(dir, { recursive: true, mode: 0o750 }).then(() => cb(null, dir), cb);
		},
		filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString("hex")),
	}),
	limits: { fileSize: MAX_SIZE, files: 1, fields: 2, parts: 4 },
}).single("file");

const drop = (file) => (file && file.path ? fsp.unlink(file.path).catch(() => {}) : null);

/** Записати завантажений файл. Доступ до запису й поля перевіряє маршрут до завантаження */
async function register(file, { entity, idEntity, field, idUser }) {
	if (!file) throw httpErr(400, "fields.e.file", { name: field.name });
	try {
		const f = await chat.check(file, field.type !== "image");
		if (field.type === "image" && !/^image\//.test(f.mime)) throw httpErr(400, "fields.e.image", { name: field.name });
		const code = crypto.randomBytes(16).toString("hex");
		const rel = path.relative(ROOT, file.path).split(path.sep).join("/");
		await pool.query(`INSERT INTO ${F} (code, entity, id_entity, id_field, name, mime, size, path, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`, [code, entity, idEntity, field.id, f.name.slice(0, 255), f.mime, f.size, rel, idUser || null]);
		return { code, name: f.name.slice(0, 255), size: f.size, mime: f.mime };
	} catch (e) {
		await drop(file);
		throw e;
	}
}

/** Коди з форми → записи цього ж поля цього ж запису; чужий код — помилка */
async function resolve(q, { entity, idEntity, field }, list) {
	const codes = list.map((x) => x.code);
	const [rows] = await q.query(`SELECT code, name, size, mime FROM ${F} WHERE code IN (?) AND entity = ? AND id_entity = ? AND id_field = ?`, [codes, entity, idEntity, field.id]);
	const by = new Map(rows.map((r) => [r.code, { code: r.code, name: r.name, size: Number(r.size), mime: r.mime }]));
	return codes.map((c) => {
		if (!by.has(c)) throw httpErr(400, "fields.e.file", { name: field.name });
		return by.get(c);
	});
}

/** Позначити, які файли поля лишились у значенні; решту прибере cleanup */
async function mark(q, { entity, idEntity, idField }, codes) {
	await q.query(`UPDATE ${F} SET used = ${codes.length ? "code IN (?)" : "0"} WHERE entity = ? AND id_entity = ? AND id_field = ?`, [...(codes.length ? [codes] : []), entity, idEntity, idField]);
}

async function byCode(code) {
	if (!CODE_RE.test(String(code || ""))) throw httpErr(404, "fields.e.file_missing");
	const [[f]] = await pool.query(`SELECT * FROM ${F} WHERE code = ?`, [code]);
	if (!f) throw httpErr(404, "fields.e.file_missing");
	return f;
}

/** Віддати файл: у браузері — лише фото, PDF, звук і відео; решта — завантаженням */
async function serve(f, res) {
	const full = path.join(ROOT, f.path);
	if (!full.startsWith(ROOT + path.sep)) throw httpErr(404, "fields.e.file_missing");
	const st = await fsp.stat(full).catch(() => null);
	if (!st) throw httpErr(404, "fields.e.file_missing");
	const inline = chat.INLINE.test(f.mime);
	const pdf = f.mime === "application/pdf";
	res.setHeader("Content-Type", inline ? f.mime : "application/octet-stream");
	res.setHeader("Content-Disposition", chat.disposition(inline ? "inline" : "attachment", String(f.name)));
	res.setHeader("Content-Length", st.size);
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
	res.setHeader("Content-Security-Policy", pdf ? "frame-ancestors 'self'" : "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
	res.setHeader("Cache-Control", "private, max-age=3600");
	const s = fs.createReadStream(full);
	s.on("error", (e) => {
		logging.error(e);
		res.destroy(e);
	});
	s.pipe(res);
}

/** Видалити непотрібні файли: прибрані зі значення або завантажені й не збережені — через добу; після видалення поля чи запису — одразу */
async function cleanup({ all = false, entity = null, idEntity = null, idField = null } = {}) {
	const where = all ? ["1 = 1"] : ["used = 0", "date_add < NOW() - INTERVAL 1 DAY"];
	const params = [];
	if (entity) where.push("entity = ?"), params.push(entity);
	if (idEntity) where.push("id_entity = ?"), params.push(idEntity);
	if (idField) where.push("id_field = ?"), params.push(idField);
	if (all && !idEntity && !idField) throw new Error("fields files cleanup: empty scope");
	for (;;) {
		const [rows] = await pool.query(`SELECT id, path FROM ${F} WHERE ${where.join(" AND ")} ORDER BY id LIMIT 500`, params);
		if (!rows.length) return;
		for (const r of rows) await fsp.unlink(path.join(ROOT, r.path)).catch(() => {});
		await pool.query(`DELETE FROM ${F} WHERE id IN (?)`, [rows.map((r) => r.id)]);
	}
}

module.exports = { ensureTable, upload, drop, register, resolve, mark, byCode, serve, cleanup, MAX_SIZE };
