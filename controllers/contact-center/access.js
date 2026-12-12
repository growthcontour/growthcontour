"use strict";
const { createGuard } = require("../common/accessGuard");

/**
 * Права контакт-центру (до 0.0.0.8 діалоги не перевіряли права взагалі):
 *   contact-center          — view: діалоги, історія, файли, відвідувачі; edit: відповідати, передавати, статуси,
 *                              форми, ліди й замовлення з чату; delete: видаляти діалоги
 *   contact_center.channels — view: канали; edit: налаштування сайтів веб-чату
 *   contact_center.comments / contact_center.social — свої розділи (перевіряють і власні маршрути)
 * Вебхуки месенджерів — без входу. Push-підписки — будь-кому, хто увійшов.
 */
module.exports = createGuard({
	match: /^\/(api\/)?contact-center\//,
	publicPaths: [/^\/api\/contact-center\/webhook\//],
	rules: [
		{ re: /^\/api\/contact-center\/push\//, slug: null },
		{ re: /^\/(api\/)?contact-center\/webchat\/settings\//, slug: "contact_center.channels", action: "edit" },
		{ re: /^\/(api\/)?contact-center\/channels\//, slug: "contact_center.channels", action: "view" },
		{ re: /^\/(api\/)?contact-center\/comments\//, slug: "contact_center.comments", action: "view" },
		{ re: /^\/(api\/)?contact-center\/social\//, slug: "contact_center.social", action: "view" },
		{ re: /^\/api\/contact-center\/chat\/\d+\/delete\//, slug: "contact-center", action: "delete" },
		{ re: /^\/api\/contact-center\/chat\/\d+\/(send|upload|command|assign|status|send-form|create-lead|create-order|message\/\d+\/edit)\//, slug: "contact-center", action: "edit" },
		{ re: /^\/(api\/)?contact-center\//, slug: "contact-center", action: "view" },
	],
});
