"use strict";
/** Схеми маршрутів проєктів і задач (routes/projects/projects.js) */
const { F, T, params } = require("../core");

const member = { type: "object", properties: { id_user: T("id?"), id_department: T("id?"), role: T("str8") }, additionalProperties: false };
const status = {
	type: "object",
	properties: { id: T("id?"), name: T("str64"), kind: T("str8"), color: T("str7"), wip_limit: T("uint") },
	required: ["name"],
	additionalProperties: false,
};
const project = "name:str255 code:txt10 description:txt100000 status:str16 priority:str8 color:str7 id_owner:id? id_client:id? id_deal:id? date_start:date date_end:date";
const task = "title:str255 description:txt200000 type:str12 priority:str8 id_status:id? id_assignee:id? id_department:id? id_parent:id? estimate:num date_start:date due_date:date tags:txt255 repeat_unit:txt5 repeat_every:uint repeat_until:date story_points:uint? id_sprint:id? id_release:id? id_epic:id?";

module.exports = {
	id: { params: params("id") },
	tid: { params: params("tid") },
	idPage: { params: params("id"), body: F("page:uint size:uint") },
	tidPage: { params: params("tid"), body: F("page:uint size:uint") },
	list: { body: F("status:txt16 q:txt100 mine:bool page:uint size:uint") },
	users: { body: F("q:txt100") },
	create: { body: F(project + " id_template:id?", ["name"], { members: { type: "array", maxItems: 500, items: member } }) },
	update: { params: params("id"), body: F(project + " weekly_report:bool") },
	report: { body: F("from:date to:date all:bool") },
	members: { params: params("id"), body: F("", [], { members: { type: "array", maxItems: 500, items: member } }) },
	statuses: { params: params("id"), body: F("", ["statuses"], { statuses: { type: "array", minItems: 1, maxItems: 30, items: status } }) },
	taskList: { params: params("id"), body: F("q:txt100 id_status:id? id_assignee:id? mine:bool overdue:bool open:bool type:txt12 priority:txt8 with_subtasks:bool sprint:txt16 id_epic:id?") },
	calendar: { params: params("id"), body: F("from:date to:date q:txt100 id_assignee:id? mine:bool open:bool type:txt12 priority:txt8", ["from", "to"]) },
	mine: { body: F("done:bool") },
	workload: { body: F("weeks:uint") },
	projWorkload: { params: params("id"), body: F("weeks:uint") },
	saveTemplate: { params: params("id"), body: F("name:str255 description:txt1000", ["name"]) },
	tplId: { params: params("tid") },
	quick: { body: F(task + " id_project:id ref_type:txt16 ref_id:id?", ["title", "id_project"]) },
	empty: { body: F("") },
	eid: { params: params("eid") },
	timerStop: { body: F("note:txt500") },
	timeAdd: { params: params("tid"), body: F("minutes:uint hours:num work_date:date note:txt500 billable:bool") },
	timeEdit: { params: params("eid"), body: F("minutes:uint hours:num work_date:date note:txt500 billable:bool") },
	week: { body: F("week:date") },
	submit: { body: F("from:date to:date", ["from", "to"]) },
	decide: { body: F("ids:ids approve:bool note:txt500", ["ids"]) },
	finance: { params: params("id"), body: F("from:date to:date") },
	budget: { params: params("id"), body: F("billing:str10 currency:txt3 budget_amount:num? budget_hours:num? hourly_rate:num? retainer_hours:num?") },
	rates: {
		params: params("id"),
		body: F("", ["rates"], { rates: { type: "array", maxItems: 500, items: { type: "object", properties: { id_user: T("id"), bill_rate: { anyOf: [T("num"), { type: "null" }, { type: "string", maxLength: 0 }] }, cost_rate: { anyOf: [T("num"), { type: "null" }, { type: "string", maxLength: 0 }] } }, required: ["id_user"], additionalProperties: false } } }),
	},
	billed: { params: params("id"), body: F("ids:ids ref:txt64", ["ids"]) },
	sid: { params: params("id sid") },
	sprintSave: { params: params("id"), body: F("id:id? name:txt100 goal:txt500 date_start:date date_end:date capacity_hours:num?") },
	sprintClose: { params: params("id sid"), body: F("move_to:id?") },
	moveSprint: { params: params("id"), body: F("ids:ids id_sprint:id?", ["ids"]) },
	releaseSave: { params: params("id"), body: F("id:id? name:str64 description:txt1000 date_release:date notes:txt100000", ["name"]) },
	gitSave: { params: params("id"), body: F("id:id? provider:str10 repo_url:str255 id_status_merged:id? active:bool new_secret:bool", ["provider", "repo_url"]) },
	wikiSave: { params: params("id"), body: F("id:id? id_parent:id? title:str255 body:txt1000000", ["title"]) },
	vid: { params: params("id sid vid") },
	vaultSave: { params: params("id"), body: F("id:id? title:str255 url:txt500 login:txt255 secret:txt4000 note:txt1000", ["title"]) },
	reveal: { params: params("id sid"), body: F("action:txt8") },
	taskCreate: { params: params("id"), body: F(task, ["title"]) },
	taskUpdate: { params: params("tid"), body: F(task) },
	taskMove: { params: params("tid"), body: F("id_status:id sort:num", ["id_status", "sort"]) },
	checkAdd: { params: params("tid"), body: F("text:str500", ["text"]) },
	checkSet: { params: params("tid cid"), body: F("text:str500 is_done:bool") },
	checkId: { params: params("tid cid") },
	comment: { params: params("tid"), body: F("body:str20000", ["body"]) },
	watch: { params: params("tid"), body: F("id_user:id? on:bool") },
	link: { params: params("tid"), body: F("kind:str10 number:str20", ["kind", "number"]) },
};
