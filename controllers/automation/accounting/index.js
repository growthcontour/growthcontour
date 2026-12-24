"use strict";

/**
 * Сутності автоматизацій обліку: гроші, рахунки й каси, взаєморозрахунки, залишки товарів, податковий календар, проводки,
 * погодження, облікові документи. Пакети країн додають свої (податкові накладні, звіти) через sdk.automations.register.
 */
module.exports = [...require("./money"), require("./settlements"), require("./stock"), require("./tax-calendar"), ...require("./documents")];
