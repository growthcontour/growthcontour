/**
 * Сумісність для старих маршрутів зі стилем колбеків: connection.query(sql, params, cb) і connection.promise().
 * Окремого пулу більше немає — це той самий пул з'єднань, що й config/database/connection_pool.js
 * (mysql2/promise тримає всередині звичайний пул: pool.pool). Налаштування, ліміт з'єднань і діагностика — там.
 */
module.exports = require("./connection_pool").pool;
