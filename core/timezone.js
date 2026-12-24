"use strict";

/**
 * Часовий пояс бізнесу для фонових задач (розклади, "сьогодні", тихі години, межі днів у звітах).
 * Порядок: APP_TZ у .env → TZ процесу → пояс сервера → UTC. Користувачі бачать дати у своєму поясі
 * (профіль → офіс → браузер), а тут — лише серверна частина.
 */
function valid(tz) {
	if (!tz) return false;
	try {
		new Intl.DateTimeFormat("en", { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

const TZ = [process.env.APP_TZ, process.env.TZ, Intl.DateTimeFormat().resolvedOptions().timeZone].find(valid) || "UTC";

module.exports = { TZ, valid };
