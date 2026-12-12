"use strict";
/**
 * Схеми маршрутів SEO-шаблонів (routes/catalog/products/seo.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/catalog/products/seo/preview/
	productsSeoPreview: { body: F("entity:str40 id:id? descriptions:any", ["entity"]) },
	// POST /api/catalog/products/seo/test/
	productsSeoTest: { body: F("entity:str40 id:id? cfg:obj?", ["entity"]) },
	// POST /api/catalog/products/seo/duplicates/
	productsSeoDuplicates: { body: F("entity:str40 field:str40 id_lang:uint?", ["entity"]) },
};
