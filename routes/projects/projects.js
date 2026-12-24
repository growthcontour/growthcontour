"use strict";
/**
 * Проєкти і задачі. Права: розділ "projects" / "projects.all" і роль користувача в проєкті
 * (controllers/projects/access.js): viewer — перегляд, member — задачі, manager — проєкт, учасники, статуси.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/projects/routes");
const logging = require("../../logging/logging");
const access = require("../../controllers/projects/access");
const projects = require("../../controllers/projects/projects");
const tasks = require("../../controllers/projects/tasks");
const time = require("../../controllers/projects/time");
const agile = require("../../controllers/projects/agile");
const git = require("../../controllers/projects/git");
const wiki = require("../../controllers/projects/wiki");
const vault = require("../../controllers/projects/vault");
const reports = require("../../controllers/projects/reports");

access.ensurePages();

const RANK = { viewer: 1, member: 2, manager: 3 };
const idOf = (v) => parseInt(v, 10);

const deny = (req, res, status, key) => {
	const msg = req.__(key);
	if (req.method === "GET") return res.status(status).render("pages/error/404", { i18n: req, message: msg, error: { status } });
	return res.status(status).json({ ok: false, error: msg });
};

/** Розділ: право projects <action> */
const need = (action) => (req, res, next) => (access.can(req, action) ? next() : deny(req, res, 403, "projects.e.forbidden"));

/** Проєкт із :id і мінімальна роль у ньому; роль — у req.role */
const inProject =
	(min = "viewer") =>
	async (req, res, next) => {
		try {
			const role = await access.roleIn(req, idOf(req.params.id));
			if (!role) return deny(req, res, 404, "projects.e.not_found");
			if (RANK[role] < RANK[min]) return deny(req, res, 403, "projects.e.forbidden");
			req.role = role;
			req.idProject = idOf(req.params.id);
			next();
		} catch (e) {
			logging.error(e);
			deny(req, res, 500, "common.server_error");
		}
	};

/** Задача з :tid: її проєкт і мінімальна роль */
const inTask =
	(min = "viewer") =>
	async (req, res, next) => {
		try {
			const idProject = await tasks.projectOf(idOf(req.params.tid));
			const role = idProject ? await access.roleIn(req, idProject) : null;
			if (!role) return deny(req, res, 404, "projects.e.task_not_found");
			if (RANK[role] < RANK[min]) return deny(req, res, 403, "projects.e.forbidden");
			req.role = role;
			req.idProject = idProject;
			req.idTask = idOf(req.params.tid);
			next();
		} catch (e) {
			logging.error(e);
			deny(req, res, 500, "common.server_error");
		}
	};

const handle = (fn) => async (req, res) => {
	try {
		res.json(await fn(req));
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: e.status ? req.__(e.message) : req.__("common.server_error") });
	}
};
const L = (req) => ({
	statuses: projects.STATUSES,
	priorities: projects.PRIORITIES,
	roles: projects.ROLES,
	kinds: projects.KINDS,
	types: tasks.TYPES,
	links: tasks.LINKS,
	canAdd: access.can(req, "add"),
	canDelete: access.can(req, "delete"),
	finView: access.finance(req, "view"),
	finEdit: access.finance(req, "edit"),
	vaultView: access.vault(req, "view"),
	vaultEdit: access.vault(req, "edit"),
	vaultDelete: access.vault(req, "delete"),
	me: access.uid(req),
});
const render = (view, data) => async (req, res) => {
	try {
		res.render("pages/projects/" + view, { i18n: req, user: req.user, header: { navbar: "projects" }, ...L(req), ...(await data(req)) });
	} catch (e) {
		if (e.status === 404) return deny(req, res, 404, "projects.e.not_found");
		logging.error(e);
		deny(req, res, 500, "common.server_error");
	}
};

/* ─── Сторінки ─── */

// Новий проєкт з угоди: /projects/?new=1&deal=<id> — назва і клієнт з угоди (з правом перегляду угод)
const dealPrefill = async (req) => {
	const id = parseInt(req.query.deal, 10);
	if (!id || !auth.hasPermission(req, "deals", "view")) return null;
	const pool = require("../../config/database/connection_pool");
	const P = require("../../config/config").get("configDatabase").prefix;
	const [[d]] = await pool.query(`SELECT d.id, d.title, d.id_client, c.display_name AS client_name, d.id_user FROM \`${P}deals\` d LEFT JOIN \`${P}clients\` c ON c.id = d.id_client WHERE d.id = ?`, [id]);
	if (!d) return null;
	if (!auth.hasPermission(req, "deals.all", "view") && d.id_user && d.id_user !== access.uid(req)) return null;
	return { id: d.id, title: d.title, id_client: d.id_client, client_name: d.client_name };
};
router.get("/projects/", auth.isAuthenticated, need("view"), render("index", async (req) => ({ departments: await projects.departments(), templates: await projects.templates(), dealPrefill: await dealPrefill(req) })));
router.get("/projects/my/", auth.isAuthenticated, need("view"), render("my", async () => ({ departments: await projects.departments() })));
router.get("/projects/reports/", auth.isAuthenticated, need("view"), render("reports", async () => ({})));
router.get("/projects/timesheet/", auth.isAuthenticated, need("view"), render("timesheet", async () => ({})));
router.get("/projects/approvals/", auth.isAuthenticated, need("view"), render("approvals", async () => ({})));
router.get("/projects/workload/", auth.isAuthenticated, need("view"), render("workload", async () => ({ departments: await projects.departments() })));
router.get(
	"/projects/:id/",
	auth.isAuthenticated,
	validate(vr.id),
	inProject("viewer"),
	render("view", async (req) => ({
		project: noMoney(req, await projects.get(req.idProject)),
		role: req.role,
		departments: await projects.departments(),
		myDepartment: await access.departmentOf(req),
	}))
);

/* ─── Проєкти ─── */

router.post("/api/projects/list/", auth.isAuthenticated, need("view"), validate(vr.list), handle(async (req) => projects.list(req.body || {}, await access.scope(req), access.uid(req))));
router.post(
	"/api/projects/my/tasks/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.mine),
	handle(async (req) => ({ ok: true, rows: await tasks.mine(access.uid(req), await access.departmentOf(req), await access.scope(req), req.body || {}) }))
);
router.post("/api/projects/workload/data/", auth.isAuthenticated, need("view"), validate(vr.workload), handle(async (req) => ({ ok: true, ...(await tasks.workload(await access.scope(req), (req.body || {}).weeks)) })));
router.post("/api/projects/templates/", auth.isAuthenticated, need("view"), validate(vr.empty), handle(async () => ({ ok: true, rows: await projects.templates() })));
router.post("/api/projects/templates/:tid/delete/", auth.isAuthenticated, need("edit"), validate(vr.tplId), handle((req) => projects.deleteTemplate(idOf(req.params.tid))));
router.post(
	"/api/projects/pickable/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.empty),
	handle(async (req) => ({ ok: true, rows: await projects.pickable(access.seeAll(req) && access.can(req, "edit"), access.uid(req), await access.departmentOf(req)) }))
);
// Швидка задача з іншого розділу: роль у вибраному проєкті — щонайменше учасник
router.post("/api/projects/tasks/quick/", auth.isAuthenticated, need("view"), validate(vr.quick), async (req, res, next) => {
	try {
		const role = await access.roleIn(req, idOf(req.body.id_project));
		if (!role) return deny(req, res, 404, "projects.e.not_found");
		if (RANK[role] < RANK.member) return deny(req, res, 403, "projects.e.forbidden");
		next();
	} catch (e) {
		logging.error(e);
		deny(req, res, 500, "common.server_error");
	}
}, handle((req) => tasks.quick(req.body || {}, access.uid(req))));
router.post("/api/projects/reports/portfolio/", auth.isAuthenticated, need("view"), validate(vr.report), handle(async (req) => ({ ok: true, rows: await reports.portfolio(await access.scope(req), access.finance(req, "view"), req.body || {}) })));
router.post("/api/projects/reports/overdue/", auth.isAuthenticated, need("view"), validate(vr.report), handle(async (req) => ({ ok: true, rows: await reports.overdue(await access.scope(req)) })));
router.post("/api/projects/reports/time/", auth.isAuthenticated, need("view"), validate(vr.report), handle(async (req) => ({ ok: true, ...(await reports.timeByPeople(await access.scope(req), req.body || {})) })));
router.post("/api/projects/reports/accuracy/", auth.isAuthenticated, need("view"), validate(vr.report), handle(async (req) => ({ ok: true, ...(await reports.accuracy(await access.scope(req), req.body || {})) })));
router.post("/api/projects/create/", auth.isAuthenticated, need("add"), validate(vr.create), handle((req) => projects.create(req.body || {}, access.uid(req))));
router.post("/api/projects/users/", auth.isAuthenticated, need("view"), validate(vr.users), handle(async (req) => ({ ok: true, rows: await projects.users((req.body || {}).q) })));
// Бюджет і ставку проєкту бачать лише з правом projects.finance
const MONEY = ["billing", "currency", "budget_amount", "budget_hours", "hourly_rate", "retainer_hours"];
const noMoney = (req, p) => {
	if (!access.finance(req, "view")) for (const k of MONEY) delete p[k];
	return p;
};
router.post("/api/projects/:id/", auth.isAuthenticated, validate(vr.id), inProject("viewer"), handle(async (req) => ({ ok: true, project: noMoney(req, await projects.get(req.idProject)), role: req.role })));
router.post("/api/projects/:id/update/", auth.isAuthenticated, validate(vr.update), inProject("manager"), handle((req) => projects.update(req.idProject, req.body || {})));
router.post("/api/projects/:id/save-template/", auth.isAuthenticated, validate(vr.saveTemplate), inProject("manager"), handle((req) => projects.saveTemplate(req.idProject, req.body || {}, access.uid(req))));
router.post("/api/projects/:id/members/", auth.isAuthenticated, validate(vr.members), inProject("manager"), handle((req) => projects.setMembers(req.idProject, (req.body || {}).members)));
router.post("/api/projects/:id/statuses/", auth.isAuthenticated, validate(vr.statuses), inProject("manager"), handle((req) => projects.saveStatuses(req.idProject, (req.body || {}).statuses)));
router.post("/api/projects/:id/delete/", auth.isAuthenticated, validate(vr.id), need("delete"), inProject("manager"), handle((req) => projects.remove(req.idProject, access.uid(req))));

/* ─── Задачі ─── */

router.post(
	"/api/projects/:id/tasks/",
	auth.isAuthenticated,
	validate(vr.taskList),
	inProject("viewer"),
	handle(async (req) => ({ ok: true, rows: await tasks.list(req.idProject, req.body || {}, access.uid(req), await access.departmentOf(req)) }))
);
router.post("/api/projects/:id/tasks/create/", auth.isAuthenticated, validate(vr.taskCreate), inProject("member"), handle((req) => tasks.create(req.idProject, req.body || {}, access.uid(req))));

router.post("/api/projects/:id/gantt/", auth.isAuthenticated, validate(vr.taskList), inProject("viewer"), handle(async (req) => ({ ok: true, ...(await tasks.gantt(req.idProject, req.body || {})) })));
router.post(
	"/api/projects/:id/calendar/",
	auth.isAuthenticated,
	validate(vr.calendar),
	inProject("viewer"),
	handle(async (req) => ({ ok: true, rows: await tasks.calendar(req.idProject, req.body.from, req.body.to, req.body || {}) }))
);
router.post("/api/projects/:id/workload/", auth.isAuthenticated, validate(vr.projWorkload), inProject("viewer"), handle(async (req) => ({ ok: true, ...(await tasks.workload(null, (req.body || {}).weeks, req.idProject)) })));

const T = "/api/projects/tasks/:tid";
router.post(`${T}/`, auth.isAuthenticated, validate(vr.tid), inTask("viewer"), handle(async (req) => ({ ok: true, task: await tasks.get(req.idTask), role: req.role })));
router.post(`${T}/update/`, auth.isAuthenticated, validate(vr.taskUpdate), inTask("member"), handle((req) => tasks.update(req.idTask, req.body || {}, access.uid(req))));
router.post(`${T}/move/`, auth.isAuthenticated, validate(vr.taskMove), inTask("member"), handle((req) => tasks.move(req.idTask, req.body || {}, access.uid(req))));
router.post(`${T}/take/`, auth.isAuthenticated, validate(vr.tid), inTask("member"), handle(async (req) => tasks.take(req.idTask, access.uid(req), await access.departmentOf(req))));
router.post(
	`${T}/delete/`,
	auth.isAuthenticated,
	validate(vr.tid),
	need("delete"),
	inTask("member"),
	handle((req) => tasks.remove(req.idTask))
);
router.post(`${T}/checklist/add/`, auth.isAuthenticated, validate(vr.checkAdd), inTask("member"), handle((req) => tasks.checklistAdd(req.idTask, (req.body || {}).text)));
router.post(`${T}/checklist/:cid/`, auth.isAuthenticated, validate(vr.checkSet), inTask("member"), handle((req) => tasks.checklistSet(req.idTask, idOf(req.params.cid), req.body || {})));
router.post(`${T}/checklist/:cid/delete/`, auth.isAuthenticated, validate(vr.checkId), inTask("member"), handle((req) => tasks.checklistDelete(req.idTask, idOf(req.params.cid))));
router.post(`${T}/comments/`, auth.isAuthenticated, validate(vr.tid), inTask("viewer"), handle(async (req) => ({ ok: true, rows: await tasks.comments(req.idTask) })));
router.post(`${T}/comment/`, auth.isAuthenticated, validate(vr.comment), inTask("member"), handle((req) => tasks.comment(req.idTask, (req.body || {}).body, access.uid(req))));
router.post(
	`${T}/comments/:cid/delete/`,
	auth.isAuthenticated,
	validate(vr.checkId),
	inTask("member"),
	handle((req) => tasks.commentDelete(req.idTask, idOf(req.params.cid), access.uid(req), req.role === "manager"))
);
router.post(`${T}/watch/`, auth.isAuthenticated, validate(vr.watch), inTask("member"), handle((req) => tasks.watch(req.idTask, idOf((req.body || {}).id_user) || access.uid(req), !!(req.body || {}).on)));
router.post(`${T}/link/`, auth.isAuthenticated, validate(vr.link), inTask("member"), handle((req) => tasks.link(req.idTask, req.body || {})));
router.post(`${T}/links/:cid/delete/`, auth.isAuthenticated, validate(vr.checkId), inTask("member"), handle((req) => tasks.unlink(req.idTask, idOf(req.params.cid))));

/* ─── Час: таймер, записи, таймшит, затвердження ─── */

const isManagerOf = (req) => async (idProject) => idProject && (await access.roleIn(req, idProject)) === "manager";
/** Запис часу: свій або керівника проєкту */
const onEntry = async (req, res, next) => {
	try {
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const [[e]] = await pool.query(`SELECT id_user, id_project FROM \`${P}tasks_time\` WHERE id = ?`, [idOf(req.params.eid)]);
		if (!e) return deny(req, res, 404, "projects.e.not_found");
		req.isManager = await isManagerOf(req)(e.id_project);
		if (!req.isManager && e.id_user !== access.uid(req)) return deny(req, res, 403, "projects.e.forbidden");
		next();
	} catch (err) {
		logging.error(err);
		deny(req, res, 500, "common.server_error");
	}
};

router.post("/api/projects/timer/", auth.isAuthenticated, need("view"), validate(vr.empty), handle(async (req) => ({ ok: true, timer: await time.timerState(access.uid(req)) })));
router.post("/api/projects/timer/stop/", auth.isAuthenticated, need("view"), validate(vr.timerStop), handle((req) => time.timerStop(access.uid(req), (req.body || {}).note)));
router.post(`${T}/timer/start/`, auth.isAuthenticated, validate(vr.tid), inTask("member"), handle((req) => time.timerStart(req.idTask, access.uid(req))));
router.post(`${T}/time/`, auth.isAuthenticated, validate(vr.tid), inTask("viewer"), handle(async (req) => ({ ok: true, ...(await time.forTask(req.idTask)) })));
router.post(`${T}/time/add/`, auth.isAuthenticated, validate(vr.timeAdd), inTask("member"), handle((req) => time.add(req.idTask, req.body || {}, access.uid(req))));
router.post("/api/projects/time/:eid/update/", auth.isAuthenticated, need("view"), validate(vr.timeEdit), onEntry, handle((req) => time.edit(idOf(req.params.eid), req.body || {}, access.uid(req), req.isManager)));
router.post("/api/projects/time/:eid/delete/", auth.isAuthenticated, need("view"), validate(vr.eid), onEntry, handle((req) => time.remove(idOf(req.params.eid), access.uid(req), req.isManager)));
router.post("/api/projects/timesheet/", auth.isAuthenticated, need("view"), validate(vr.week), handle(async (req) => ({ ok: true, ...(await time.week(access.uid(req), (req.body || {}).week)) })));
router.post("/api/projects/timesheet/submit/", auth.isAuthenticated, need("view"), validate(vr.submit), handle((req) => time.submitWeek(access.uid(req), req.body.from, req.body.to)));
router.post(
	"/api/projects/approvals/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.empty),
	handle(async (req) => ({ ok: true, rows: await time.pending(access.uid(req), access.seeAll(req) && access.can(req, "edit")) }))
);
router.post("/api/projects/approvals/decide/", auth.isAuthenticated, need("edit"), validate(vr.decide), handle((req) => time.decide(req.body.ids, !!req.body.approve, req.body.note, access.uid(req), isManagerOf(req))));

/* ─── Гроші проєкту: право projects.finance і роль керівника ─── */

const fin = (action) => (req, res, next) => (access.finance(req, action) ? next() : deny(req, res, 403, "projects.e.forbidden"));
router.post("/api/projects/:id/finance/", auth.isAuthenticated, validate(vr.finance), fin("view"), inProject("manager"), handle(async (req) => ({ ok: true, ...(await time.finance(req.idProject, req.body.from, req.body.to)) })));
router.post("/api/projects/:id/budget/", auth.isAuthenticated, validate(vr.budget), fin("edit"), inProject("manager"), handle((req) => time.setBudget(req.idProject, req.body || {})));
router.post("/api/projects/:id/rates/", auth.isAuthenticated, validate(vr.id), fin("view"), inProject("manager"), handle(async (req) => ({ ok: true, rows: await time.rates(req.idProject) })));
router.post("/api/projects/:id/rates/save/", auth.isAuthenticated, validate(vr.rates), fin("edit"), inProject("manager"), handle((req) => time.saveRates(req.idProject, req.body.rates)));
router.post("/api/projects/:id/unbilled/", auth.isAuthenticated, validate(vr.id), fin("view"), inProject("manager"), handle(async (req) => ({ ok: true, rows: await time.unbilled(req.idProject) })));
router.post("/api/projects/:id/mark-billed/", auth.isAuthenticated, validate(vr.billed), fin("edit"), inProject("manager"), handle((req) => time.markBilled(req.idProject, req.body.ids, req.body.ref)));

/* ─── Agile: спринти, беклог, burndown, швидкість, релізи, епіки ─── */

const sid = (req) => idOf(req.params.sid);
router.post(
	"/api/projects/:id/agile/",
	auth.isAuthenticated,
	validate(vr.id),
	inProject("viewer"),
	handle(async (req) => ({
		ok: true,
		sprints: await agile.sprints(req.idProject),
		backlog: await agile.backlog(req.idProject),
		releases: await agile.releases(req.idProject),
		epics: await agile.epics(req.idProject),
		velocity: await agile.velocity(req.idProject),
	}))
);
router.post("/api/projects/:id/sprints/save/", auth.isAuthenticated, validate(vr.sprintSave), inProject("manager"), handle((req) => agile.sprintSave(req.idProject, req.body || {})));
router.post("/api/projects/:id/sprints/move/", auth.isAuthenticated, validate(vr.moveSprint), inProject("member"), handle((req) => agile.moveToSprint(req.idProject, req.body.ids, req.body.id_sprint)));
router.post("/api/projects/:id/sprints/:sid/tasks/", auth.isAuthenticated, validate(vr.sid), inProject("viewer"), handle(async (req) => ({ ok: true, rows: await agile.sprintTasks(sid(req)) })));
router.post("/api/projects/:id/sprints/:sid/start/", auth.isAuthenticated, validate(vr.sid), inProject("manager"), handle((req) => agile.sprintStart(req.idProject, sid(req))));
router.post("/api/projects/:id/sprints/:sid/close/", auth.isAuthenticated, validate(vr.sprintClose), inProject("manager"), handle((req) => agile.sprintClose(req.idProject, sid(req), (req.body || {}).move_to)));
router.post("/api/projects/:id/sprints/:sid/delete/", auth.isAuthenticated, validate(vr.sid), inProject("manager"), handle((req) => agile.sprintDelete(req.idProject, sid(req))));
router.post("/api/projects/:id/sprints/:sid/burndown/", auth.isAuthenticated, validate(vr.sid), inProject("viewer"), handle(async (req) => ({ ok: true, ...(await agile.burndown(req.idProject, sid(req))) })));
router.post("/api/projects/:id/releases/save/", auth.isAuthenticated, validate(vr.releaseSave), inProject("manager"), handle((req) => agile.releaseSave(req.idProject, req.body || {})));
router.post("/api/projects/:id/releases/:sid/notes/", auth.isAuthenticated, validate(vr.sid), inProject("viewer"), handle((req) => agile.releaseNotes(req.idProject, sid(req))));
router.post("/api/projects/:id/releases/:sid/publish/", auth.isAuthenticated, validate(vr.sid), inProject("manager"), handle((req) => agile.releasePublish(req.idProject, sid(req))));
router.post("/api/projects/:id/releases/:sid/delete/", auth.isAuthenticated, validate(vr.sid), inProject("manager"), handle((req) => agile.releaseDelete(req.idProject, sid(req))));

/* ─── GitHub / GitLab ─── */

// Вебхук репозиторію: без входу в систему, перевірка — підпис або токен GitLab (controllers/projects/git.js)
router.post("/api/projects/git/hook/:token/", async (req, res) => {
	try {
		const r = await git.hook(String(req.params.token || ""), req.headers, req.body);
		res.status(r.status).json(r.body);
	} catch (e) {
		logging.error(e);
		res.status(500).json({ ok: false });
	}
});
router.post("/api/projects/:id/git/", auth.isAuthenticated, validate(vr.id), inProject("manager"), handle(async (req) => ({ ok: true, rows: await git.list(req.idProject) })));
router.post("/api/projects/:id/git/save/", auth.isAuthenticated, validate(vr.gitSave), inProject("manager"), handle((req) => git.save(req.idProject, req.body || {})));
router.post("/api/projects/:id/git/:sid/delete/", auth.isAuthenticated, validate(vr.sid), inProject("manager"), handle((req) => git.remove(req.idProject, sid(req))));
router.post(`${T}/git/`, auth.isAuthenticated, validate(vr.tid), inTask("viewer"), handle(async (req) => ({ ok: true, rows: await git.forTask(req.idTask) })));

/* ─── Вікі ─── */

router.post("/api/projects/:id/wiki/", auth.isAuthenticated, validate(vr.id), inProject("viewer"), handle(async (req) => ({ ok: true, rows: await wiki.tree(req.idProject) })));
router.post("/api/projects/:id/wiki/save/", auth.isAuthenticated, validate(vr.wikiSave), inProject("member"), handle((req) => wiki.save(req.idProject, req.body || {}, access.uid(req))));
router.post("/api/projects/:id/wiki/:sid/", auth.isAuthenticated, validate(vr.sid), inProject("viewer"), handle(async (req) => ({ ok: true, page: await wiki.page(req.idProject, sid(req)) })));
router.post("/api/projects/:id/wiki/:sid/delete/", auth.isAuthenticated, validate(vr.sid), inProject("member"), handle((req) => wiki.remove(req.idProject, sid(req))));
router.post("/api/projects/:id/wiki/:sid/versions/", auth.isAuthenticated, validate(vr.sid), inProject("viewer"), handle(async (req) => ({ ok: true, rows: await wiki.versions(req.idProject, sid(req)) })));
router.post("/api/projects/:id/wiki/:sid/versions/:vid/", auth.isAuthenticated, validate(vr.vid), inProject("viewer"), handle(async (req) => ({ ok: true, version: await wiki.version(req.idProject, sid(req), idOf(req.params.vid)) })));
router.post("/api/projects/:id/wiki/:sid/versions/:vid/restore/", auth.isAuthenticated, validate(vr.vid), inProject("member"), handle((req) => wiki.restore(req.idProject, sid(req), idOf(req.params.vid), access.uid(req))));

/* ─── Сховище доступів: право projects.vault і роль учасника ─── */

const vlt = (action) => (req, res, next) => (access.vault(req, action) ? next() : deny(req, res, 403, "projects.e.forbidden"));
router.post("/api/projects/:id/vault/", auth.isAuthenticated, validate(vr.id), vlt("view"), inProject("member"), handle(async (req) => ({ ok: true, rows: await vault.list(req.idProject) })));
router.post("/api/projects/:id/vault/save/", auth.isAuthenticated, validate(vr.vaultSave), vlt("edit"), inProject("member"), handle((req) => vault.save(req.idProject, req.body || {}, access.uid(req), req.ip)));
router.post("/api/projects/:id/vault/journal/", auth.isAuthenticated, validate(vr.id), vlt("view"), inProject("manager"), handle(async (req) => ({ ok: true, rows: await vault.journal(req.idProject) })));
router.post("/api/projects/:id/vault/:sid/reveal/", auth.isAuthenticated, validate(vr.reveal), vlt("view"), inProject("member"), handle((req) => vault.reveal(req.idProject, sid(req), access.uid(req), req.ip, (req.body || {}).action)));
router.post("/api/projects/:id/vault/:sid/delete/", auth.isAuthenticated, validate(vr.sid), vlt("delete"), inProject("manager"), handle((req) => vault.remove(req.idProject, sid(req), access.uid(req), req.ip)));

/* ─── Історія змін (повний журнал змін) ─── */
const trail = require("../../controllers/common/trail");
const history = (entity, key) => async (req) => {
	const r = await trail.list({ entity, key: String(key(req)), page: (req.body || {}).page, size: 30 });
	// Гроші (ставки, бюджет) — лише з правом projects.finance
	const money = access.finance(req, "view");
	await trail.describe(r.data, req, (entity, c) => !money && (/(_rate|^budget_|^retainer_)/.test(c) || entity === "projects_rates"));
	return { ok: true, ...r };
};
router.post("/api/projects/:id/trail/", auth.isAuthenticated, validate(vr.idPage), inProject("viewer"), handle(history("projects", (req) => req.idProject)));
router.post(`${T}/trail/`, auth.isAuthenticated, validate(vr.tidPage), inTask("viewer"), handle(history("tasks", (req) => req.idTask)));

module.exports = router;
