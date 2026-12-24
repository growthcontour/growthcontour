"use strict";
/**
 * Схеми маршрутів коментарів у соцмережах (routes/contact-center/comments.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/contact-center/comments/list/
	centerCommentsList: { body: loose },
	// POST /api/contact-center/comments/count/
	centerCommentsCount: { body: F("") },
	// POST /api/contact-center/comments/sync/
	centerCommentsSync: { body: F("id_channel:uint? status:txt20 text:txt5000") },
};
