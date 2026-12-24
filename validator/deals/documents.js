"use strict";
/**
 * Схеми маршрутів документів угод (routes/deals/documents.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// GET /deals/:id/print/:type/
	idPrintTypePage: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 }, type: { type: "string", minLength: 1, maxLength: 40, pattern: "^[a-z0-9_-]+$" } }, required: ["id", "type"] }, query: F("template:uint") },
	// GET /deals/:id/documents/:did/
	idDocumentsDidPage: { params: params("id did") },
	// GET /deals/:id/documents/:did/pdf/
	documentsDidPdfPage: { params: params("id did") },
	// POST /api/deals/:id/documents/
	dealsIdDocuments: { params: params("id") },
	// POST /api/deals/:id/documents/issue/
	idDocumentsIssue: { params: params("id"), body: F("type:str40 template:uint?", ["type"]) },
	// POST /api/deals/:id/documents/:did/void/
	documentsDidVoid: { params: params("id did") },
	// POST /api/deals/:id/documents/:did/correct/ | signed/
	docCorrect: { params: params("id did"), body: F("reason:str500", ["reason"]) },
	docSigned: { params: params("id did"), body: F("date:date", ["date"]) },
	// POST /api/deals/:id/documents/:did/mail-form/
	didMailForm: { params: params("id did") },
	// POST /api/deals/:id/documents/:did/sign-link/
	didSignLink: { params: params("id did") },
	// POST /api/deals/:id/documents/:did/edo-form/ | edo-send/
	edoForm: { params: params("id did") },
	edoSend: { params: params("id did"), body: F("id_connection:id code:str32 email:str500 first:txt16 their_sign:bool", ["id_connection", "code", "email"]) },
	// POST /api/deals/:id/documents/:did/send/
	documentsDidSend: { params: params("id did"), body: F("to:str1000 subject:txt500 message:txt20000 sign:bool") },
};
