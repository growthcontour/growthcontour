"use strict";
/**
 * Перевірка ZIP-архівів (zip, xlsx, docx, ods…) ДО розпакування або читання бібліотекою.
 * Читається лише центральний каталог архіву — сам вміст не розпаковується, тому перевірка швидка й безпечна.
 *
 * Відхиляється архів, у якому:
 *  - файлів більше ARCHIVE_MAX_FILES (типово 10000);
 *  - сумарний розмір після розпакування більший за ARCHIVE_MAX_UNPACKED_MB (типово 500 МБ);
 *  - коефіцієнт стиснення будь-якого файлу або всього архіву більший за ARCHIVE_MAX_RATIO (типово 100);
 *  - є вкладені архіви (.zip, .rar, .7z, .gz, .tar, .bz2, .xz, .jar…) — якщо не дозволено allowNested;
 *  - є шляхи з "..", абсолютні шляхи, "\", диск "C:" або нульовий байт;
 *  - є символьні посилання (Unix-атрибути у зовнішніх атрибутах запису);
 *  - зашифровані записи, пошкоджений або неповний каталог.
 *
 *   const { inspectZip } = require("../helpers/archive");
 *   await inspectZip(filePath);            // кидає помилку { status: 400, code: "archive_unsafe", reason }
 *   await inspectZip(buffer, { maxFiles: 500 });
 */
const fs = require("fs");

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const limits = () => ({
	maxFiles: num(process.env.ARCHIVE_MAX_FILES, 10000),
	maxUnpacked: num(process.env.ARCHIVE_MAX_UNPACKED_MB, 500) * 1024 * 1024,
	maxRatio: num(process.env.ARCHIVE_MAX_RATIO, 100),
});

const NESTED = /\.(zip|rar|7z|gz|tgz|tar|bz2|xz|lz|lzma|zst|cab|jar|war|apk|iso)$/i;
const EOCD_SIG = 0x06054b50;
const EOCD64_LOC_SIG = 0x07064b50;
const EOCD64_SIG = 0x06064b50;
const CEN_SIG = 0x02014b50;
const MAX_COMMENT = 0xffff;

function unsafe(reason, extra) {
	return Object.assign(new Error("validation.archive_unsafe"), { status: 400, code: "archive_unsafe", reason, ...extra });
}

/** Читання діапазону байтів з файлу або буфера */
async function opener(src) {
	if (Buffer.isBuffer(src)) {
		return { size: src.length, read: async (pos, len) => src.subarray(pos, pos + len), close: async () => {} };
	}
	const fh = await fs.promises.open(src, "r");
	const { size } = await fh.stat();
	return {
		size,
		read: async (pos, len) => {
			const b = Buffer.alloc(len);
			const { bytesRead } = await fh.read(b, 0, len, pos);
			return b.subarray(0, bytesRead);
		},
		close: () => fh.close(),
	};
}

function badPath(name) {
	if (!name || name.indexOf("\u0000") !== -1) return true;
	if (name.startsWith("/") || name.includes("\\") || /^[A-Za-z]:/.test(name)) return true;
	return name.split("/").some((p) => p === "..");
}

async function inspectZip(src, opts = {}) {
	const lim = { ...limits(), ...opts };
	const f = await opener(src);
	try {
		if (f.size < 22) throw unsafe("not_zip");
		// EOCD — у кінці файлу, після нього може бути коментар до 64 КБ
		const tailLen = Math.min(f.size, 22 + MAX_COMMENT);
		const tail = await f.read(f.size - tailLen, tailLen);
		let p = -1;
		for (let i = tail.length - 22; i >= 0; i--) {
			if (tail.readUInt32LE(i) === EOCD_SIG) {
				p = i;
				break;
			}
		}
		if (p < 0) throw unsafe("not_zip");
		let entries = tail.readUInt16LE(p + 10);
		let cenSize = tail.readUInt32LE(p + 12);
		let cenOff = tail.readUInt32LE(p + 16);

		// ZIP64
		if (entries === 0xffff || cenSize === 0xffffffff || cenOff === 0xffffffff) {
			const locPos = f.size - tailLen + p - 20;
			if (locPos < 0) throw unsafe("corrupt");
			const loc = await f.read(locPos, 20);
			if (loc.readUInt32LE(0) !== EOCD64_LOC_SIG) throw unsafe("corrupt");
			const e64pos = Number(loc.readBigUInt64LE(8));
			const e64 = await f.read(e64pos, 56);
			if (e64.length < 56 || e64.readUInt32LE(0) !== EOCD64_SIG) throw unsafe("corrupt");
			entries = Number(e64.readBigUInt64LE(32));
			cenSize = Number(e64.readBigUInt64LE(40));
			cenOff = Number(e64.readBigUInt64LE(48));
		}

		if (entries > lim.maxFiles) throw unsafe("too_many_files", { limit: lim.maxFiles });
		if (cenOff + cenSize > f.size || cenSize > 64 * 1024 * 1024) throw unsafe("corrupt");

		const cen = await f.read(cenOff, cenSize);
		let pos = 0;
		let total = 0;
		let packed = 0;
		let count = 0;
		while (pos + 46 <= cen.length && cen.readUInt32LE(pos) === CEN_SIG) {
			if (++count > lim.maxFiles) throw unsafe("too_many_files", { limit: lim.maxFiles });
			const flags = cen.readUInt16LE(pos + 8);
			let csize = cen.readUInt32LE(pos + 20);
			let usize = cen.readUInt32LE(pos + 24);
			const nameLen = cen.readUInt16LE(pos + 28);
			const extraLen = cen.readUInt16LE(pos + 30);
			const commLen = cen.readUInt16LE(pos + 32);
			const madeBy = cen.readUInt16LE(pos + 4) >> 8;
			const ext = cen.readUInt32LE(pos + 38);
			const name = cen.toString(flags & 0x800 ? "utf8" : "latin1", pos + 46, pos + 46 + nameLen);

			// ZIP64 extra field (0x0001): справжні розміри
			if (usize === 0xffffffff || csize === 0xffffffff) {
				let e = pos + 46 + nameLen;
				const end = e + extraLen;
				while (e + 4 <= end) {
					const id = cen.readUInt16LE(e);
					const len = cen.readUInt16LE(e + 2);
					if (id === 0x0001) {
						let q = e + 4;
						if (usize === 0xffffffff) {
							usize = Number(cen.readBigUInt64LE(q));
							q += 8;
						}
						if (csize === 0xffffffff) csize = Number(cen.readBigUInt64LE(q));
						break;
					}
					e += 4 + len;
				}
			}

			if (flags & 0x1) throw unsafe("encrypted");
			if (badPath(name)) throw unsafe("bad_path");
			// Unix (3) — тип файлу у старших 16 бітах; 0o120000 — символьне посилання
			if (madeBy === 3 && ((ext >>> 16) & 0o170000) === 0o120000) throw unsafe("symlink");
			if (!lim.allowNested && NESTED.test(name)) throw unsafe("nested_archive");
			if (usize > 0 && csize > 0 && usize / csize > lim.maxRatio && usize > 1024 * 1024) throw unsafe("ratio", { limit: lim.maxRatio });
			if (usize > 0 && csize === 0) throw unsafe("ratio", { limit: lim.maxRatio });

			total += usize;
			packed += csize;
			if (total > lim.maxUnpacked) throw unsafe("too_large", { limit: Math.round(lim.maxUnpacked / 1048576) });
			pos += 46 + nameLen + extraLen + commLen;
		}
		if (count !== entries) throw unsafe("corrupt");
		if (packed > 0 && total / packed > lim.maxRatio && total > 1024 * 1024) throw unsafe("ratio", { limit: lim.maxRatio });
		return { files: count, unpacked: total, packed };
	} finally {
		await f.close();
	}
}

module.exports = { inspectZip };
