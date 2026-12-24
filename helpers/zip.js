"use strict";

/** ZIP-архів у пам'яті: zip([{ name, buffer }]) → Buffer. Назви — UTF-8, стиснення deflate, до 65535 файлів і 4 ГБ */
const zlib = require("zlib");

const TABLE = new Uint32Array(256).map((_, n) => {
	for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
	return n;
});
function crc32(buf) {
	let c = 0xffffffff;
	for (const b of buf) c = TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function zip(files, at = new Date()) {
	const time = (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1);
	const day = ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
	const body = [];
	const index = [];
	let pos = 0;
	for (const f of files) {
		const name = Buffer.from(f.name, "utf8");
		const data = zlib.deflateRawSync(f.buffer);
		// Спільна частина місцевого й центрального заголовків: версія, прапорець UTF-8, deflate, час, контрольна сума, розміри
		const h = Buffer.alloc(26);
		h.writeUInt16LE(20, 0);
		h.writeUInt16LE(0x0800, 2);
		h.writeUInt16LE(8, 4);
		h.writeUInt16LE(time, 6);
		h.writeUInt16LE(day, 8);
		h.writeUInt32LE(crc32(f.buffer), 10);
		h.writeUInt32LE(data.length, 14);
		h.writeUInt32LE(f.buffer.length, 18);
		h.writeUInt16LE(name.length, 22);
		const tail = Buffer.alloc(14);
		tail.writeUInt32LE(pos, 10);
		body.push(Buffer.from([0x50, 0x4b, 3, 4]), h, name, data);
		index.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), h, tail, name);
		pos += 30 + name.length + data.length;
	}
	const central = Buffer.concat(index);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(central.length, 12);
	end.writeUInt32LE(pos, 16);
	return Buffer.concat([...body, central, end]);
}

module.exports = { zip, crc32 };
