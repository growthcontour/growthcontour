"use strict";
/**
 * Схеми маршрутів структури компанії: офіси, відділи, люди (routes/company/company.js).
 * Згенеровано за полями, які читають обробники; поля зі складною будовою глибше перевіряють контролери.
 */
const { F, params } = require("../core");

const loose = { type: "object", maxProperties: 300 };

module.exports = {
	// POST /api/company/offices/list/
	companyOfficesList: { body: F("archived:bool") },
	// POST /api/company/offices/:id/get/
	officesIdGet: { params: params("id") },
	// POST /api/company/offices/save/
	companyOfficesSave: { body: F("id:id? data:obj") },
	// POST /api/company/offices/:id/delete/
	officesIdDelete: { params: params("id") },
	// POST /api/company/departments/list/
	companyDepartmentsList: { body: F("archived:bool") },
	// POST /api/company/departments/:id/get/
	departmentsIdGet: { params: params("id") },
	// POST /api/company/departments/save/
	companyDepartmentsSave: { body: F("id:id? data:obj") },
	// POST /api/company/departments/:id/delete/
	departmentsIdDelete: { params: params("id") },
	// POST /api/company/people/list/
	companyPeopleList: { body: F("search:str255 id_department:uint? id_office:uint? inactive:bool") },
	// POST /api/company/options/
	companyOptions: { body: F("") },
	// POST /api/company/users/:id/profile/
	usersIdProfile: { params: params("id") },
	// POST /api/company/users/:id/work/save/
	idWorkSave: { params: params("id"), body: F("data:obj") },
	// POST /api/company/users/:id/regional/save/
	idRegionalSave: { params: params("id"), body: F("data:obj") },
};
