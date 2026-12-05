"use strict";

/**
 * Автоматизації лідів — тепер у спільному рушії (Налаштування → Автоматизації, controllers/automation/engine.js,
 * сутність controllers/automation/leads.js). Цей файл лишає ті самі виклики для коду лідів:
 *   emit(event, idLead, depth, opts) — created | stage_enter | status_change; повертає кількість запусків з діями
 *     (сторінка ліда чекає на них, щоб віддати актуальну версію ліда; opts.inline лишено для сумісності — виконання завжди одразу);
 *   scanIdle() — "без змін N днів" тепер перевіряє рушій сам (раз на 5 хв, ведучий процес) — виклик лишено порожнім;
 *   drain()    — відкладені кроки тепер продовжує рушій сам (пауза в схемі).
 * Старі правила (leads_automations) рушій переносить сам при першому запуску.
 */
const engine = require("../automation/engine");

const emit = (event, idLead, depth = 0) => engine.emit("leads", event, idLead, { depth });
const scanIdle = async () => {};
const drain = async () => engine.kick();

module.exports = { emit, scanIdle, drain };