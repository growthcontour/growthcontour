"use strict";
/**
 * Схеми маршрутів користувачів (routes/users/users.js): групи, доступи, запрошення, сеанси, профіль.
 * Складність пароля, формат e-mail і телефону, як і раніше, перевіряють validator/users/add.js і validator/users/edit.js.
 */
const { F, R, params } = require("../core");

const token = { type: "object", properties: { token: { type: "string", minLength: 16, maxLength: 200, pattern: "^[A-Za-z0-9_-]+$" } }, required: ["token"] };

module.exports = {
	empty: { body: F("") },
	id: { params: params("id") },
	session: { params: params("id sessionId") },
	token: { params: token },
	profileEdit: { query: F("email:str254") },
	accessPage: { query: F("group:uint?") },
	accessSave: { body: F("id_group:id id_page:id action:str20 value:bool", ["id_group", "id_page", "action"]) },
	userDelete: { body: F("id_user:id", ["id_user"]) },
	groupSave: { body: F("id:id? names:obj active:bool require_tfa:bool require_orgs:bool") },
	invite: { body: F("email:str254 id_group:id?", ["email"]) },
	add: { body: F("email:str254 first_name:str128 last_name:str128 patronymic:txt128 password:str256 id_group:id? send_email:bool") },
	password: R("id", "current_password:str256 new_password:str256 confirm_password:str256"),
	accept: { body: F("token:str200 password:str256 confirm_password:str256", ["token"]) },
	lang: { body: F("id_lang:id", ["id_lang"]) },
	basic: R("id", "first_name:str128 last_name:str128 patronymic:txt128 email:str254 phone:txt64 gender:txt20 birthday:date current_password:txt256"),
	groups: R("id", "groups:ids", ["groups"]),
	organizations: R("id", "organizations:ids", ["organizations"]),
};
