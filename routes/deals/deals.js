const express = require("express");
const i18n = require("../../config/i18n/i18n");
const LOCALE = process.env.APP_LOCALE || "uk";
// Префікс номера угоди — мовою системи, щоб нумерація не залежала від мови користувача
const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});
const router = express.Router();

// Controllers
const authorizationControllers = require("../../controllers/authorization/authorization");
// END Controllers

//Database connection
const connection = require("../../config/database/database");
const connection_pool = require("../../config/database/connection_pool");
//END Database connection

// Logging
const logging = require("../../logging/logging");
// END Logging

// Configuration
const config = require("../../config/config");
const configDatabase = config.get("configDatabase");
// END Configuration

//  Validator
const validator_leads_add = require("../../validator/leads/add");
// END Validator

const { getIO } = require('../../controllers/socket/socket');
const dealItems = require("../../controllers/deals/items");
const dealsAccess = require("../../controllers/deals/access");
const T = require("../../helpers/t");
// Мова назв етапів, воронок, типів… — мова користувача (ціле число, безпечно для підстановки в SQL)
const langOf = (req) => parseInt(req.user && req.user.id_lang, 10) || 1;
const userName = (req) => [req.user.lastName || req.user.last_name, req.user.firstName || req.user.first_name].filter(Boolean).join(" ") || "#" + req.user.id;
dealsAccess.ensurePage();
// Картки угод: чужу угоду без права deals.all не видно
router.use(dealsAccess.guard);
// Дошка й прогноз без deals.all — лише свої угоди
// Фільтр звітів угод: без deals.all — лише свої; з обмеженням організацій — лише угоди цих організацій (__orgs)
const ownOnly = (req) => ({ ...(dealsAccess.seeAll(req) ? req.body || {} : { ...(req.body || {}), id_user: req.user.userId }), __orgs: dealsAccess.orgsOf(req) });
const { validate } = require("../../validator/core");
const vr = require("../../validator/deals/routes");
// Основна валюта й символи — з довідника валют каталогу
const currencyLib = require("../../controllers/orders/currency");

const sendError = (res, error) => {
    if (!error.status) logging.error(error);
    res.status(error.status || 500).json({
        error: error.status ? error.message : "Server error",
        code: error.code,
        shortages: error.shortages,
        fields: error.fields,
    });
};
const io = getIO();

// ============================================================
// КАЛЕНДАР УГОДИ
// ============================================================

// Допоміжна функція: SQL-умова видимості події для конкретного користувача
// visibility_type: private / all / custom
function calendarVisibilitySql(userId) {
    return `
        (
            ce.visibility_type = 'all'
            OR (ce.visibility_type = 'private' AND ce.id_user_creator = ${userId})
            OR (ce.visibility_type = 'custom' AND ce.id IN (
                SELECT id_event FROM \`${configDatabase.prefix}deals_calendar_event_users\` WHERE id_user = ${userId}
            ))
        )
    `;
}

// GET
router.get("/deals", authorizationControllers.isAuthenticated, dealsAccess.need("view"), (req, res) => {
    res.render("pages/deals/index", {
        baseCurrency: currencyLib.BASE_CURRENCY,
        currencyFormats: currencyLib.formatsMap(),
        i18n: req,
        user: req.user,
        header: {
            navbar: "deals"
        }
    });
});

router.get("/deals/:id", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.id), async (req, res, next) => {
    // Не номер (settings тощо) — сторінка іншого маршруту
    if (!/^\d+$/.test(req.params.id)) return next();
    try {
        const p = configDatabase.prefix;
        const id = parseInt(req.params.id);

        if (!id) return res.status(404).send("Not found");

        // Запускаємо одразу все, що не залежить від результату головного запиту
        const [
            [[deal]],
            [[lastActivity]],
            [units],
            [taxes],
            [activityTypes],
            [activityOutcomes],
            [users],
            [lostReasons],
            [itemTypes],
            [dealItems],
        ] = await Promise.all([
            connection_pool.query(`
                SELECT
                    d.*,
                    sl.name                  AS stage_name,
                    s.color_background       AS stage_color_background,
                    s.color_text             AS stage_color_text,
                    s.stage_type,
                    s.probability            AS stage_probability,
                    pl.name                  AS pipeline_name,
                    pip.color                AS pipeline_color,
                    tl.name                  AS deal_type_name,
                    srcl.name                AS source_name,
                    lrl.name                 AS lost_reason_name,
                    CONCAT_WS(' ', u.last_name, u.first_name) AS user_name,
                    cl.display_name          AS client_name,
                    -- Контакт угоди — з картки клієнта: особа, посада, основні телефон і email
                    NULLIF(TRIM(CONCAT_WS(' ', clp.last_name, clp.first_name, clp.middle_name)), '') AS contact_name,
                    clp.job_title            AS contact_position,
                    (SELECT cp.value FROM \`${p}clients_contact_points\` cp JOIN \`${p}clients_contact_types\` ct ON ct.id = cp.id_contact_type
                      WHERE cp.id_client = d.id_client AND ct.code = 'phone' ORDER BY cp.is_primary DESC, cp.id LIMIT 1) AS contact_phone,
                    (SELECT cp.value FROM \`${p}clients_contact_points\` cp JOIN \`${p}clients_contact_types\` ct ON ct.id = cp.id_contact_type
                      WHERE cp.id_client = d.id_client AND ct.code = 'email' ORDER BY cp.is_primary DESC, cp.id LIMIT 1) AS contact_email
                FROM \`${p}deals\` d
                LEFT JOIN \`${p}deals_stage\`            s    ON s.id              = d.id_stage
                LEFT JOIN \`${p}deals_stage_lang\`        sl   ON sl.id_stage       = d.id_stage        AND sl.id_lang = ${langOf(req)}
                LEFT JOIN \`${p}deals_pipeline\`           pip  ON pip.id            = d.id_pipeline
                LEFT JOIN \`${p}deals_pipeline_lang\`      pl   ON pl.id_pipeline    = d.id_pipeline     AND pl.id_lang = ${langOf(req)}
                LEFT JOIN \`${p}deals_type_lang\`          tl   ON tl.id_deal_type   = d.id_deal_type    AND tl.id_lang = ${langOf(req)}
                LEFT JOIN \`${p}deals_source_lang\`        srcl ON srcl.id_source    = d.id_source       AND srcl.id_lang = ${langOf(req)}
                LEFT JOIN \`${p}deals_lost_reason_lang\`   lrl  ON lrl.id_lost_reason= d.id_lost_reason  AND lrl.id_lang = ${langOf(req)}
                LEFT JOIN \`${p}users\`                    u    ON u.id              = d.id_user
                LEFT JOIN \`${p}clients\`                  cl   ON cl.id             = d.id_client
                LEFT JOIN \`${p}clients_persons\`          clp  ON clp.id_client     = d.id_client
                WHERE d.id = ? AND d.active = 1
                LIMIT 1
            `, [id]),

            connection_pool.query(`
                SELECT
                    a.id, a.subject, a.result, a.date_plan, a.status,
                    tl.name  AS type_name,
                    t.color  AS type_color,
                    t.icon   AS type_icon
                FROM \`${p}deals_activity\` a
                LEFT JOIN \`${p}deals_activity_type\`      t  ON t.id              = a.id_activity_type
                LEFT JOIN \`${p}deals_activity_type_lang\` tl ON tl.id_activity_type = a.id_activity_type AND tl.id_lang = ${langOf(req)}
                WHERE a.id_deal = ? AND a.active = 1
                ORDER BY a.date_plan DESC
                LIMIT 1
            `, [id]),

            connection_pool.query(`
                SELECT u.id, ul.name, ul.name_short
                FROM \`${p}deals_unit\` u
                LEFT JOIN \`${p}deals_unit_lang\` ul ON ul.id_unit = u.id AND ul.id_lang = ${langOf(req)}
                WHERE u.active = 1 ORDER BY u.sort_order
            `),

            connection_pool.query(`
                SELECT t.id, t.rate, tl.name
                FROM \`${p}deals_tax\` t
                LEFT JOIN \`${p}deals_tax_lang\` tl ON tl.id_tax = t.id AND tl.id_lang = ${langOf(req)}
                WHERE t.active = 1 ORDER BY t.sort_order
            `),

            connection_pool.query(`
                SELECT t.id, t.color, t.icon, tl.name
                FROM \`${p}deals_activity_type\` t
                LEFT JOIN \`${p}deals_activity_type_lang\` tl ON tl.id_activity_type = t.id AND tl.id_lang = ${langOf(req)}
                WHERE t.active = 1 ORDER BY t.sort_order
            `),

            connection_pool.query(`
                SELECT o.id, o.id_activity_type, ol.name
                FROM \`${p}deals_activity_outcome\` o
                LEFT JOIN \`${p}deals_activity_outcome_lang\` ol ON ol.id_outcome = o.id AND ol.id_lang = ${langOf(req)}
                WHERE o.active = 1 ORDER BY o.sort_order
            `),

            connection_pool.query(`
                SELECT id, first_name, last_name
                FROM \`${p}users\`
                WHERE active = 1 ORDER BY last_name
            `),

            connection_pool.query(`
                SELECT l.id, ll.name
                FROM \`${p}deals_lost_reason\` l
                LEFT JOIN \`${p}deals_lost_reason_lang\` ll ON ll.id_lost_reason = l.id AND ll.id_lang = ${langOf(req)}
                WHERE l.active = 1 ORDER BY l.sort_order
            `),

            connection_pool.query(`
                SELECT t.id, tl.name
                FROM \`${p}deals_item_type\` t
                LEFT JOIN \`${p}deals_item_type_lang\` tl ON tl.id_item_type = t.id AND tl.id_lang = ${langOf(req)}
                WHERE t.active = 1 ORDER BY t.sort_order
            `),

            connection_pool.query(`
                SELECT
                    i.*,
                    ul.name_short AS unit_short,
                    tl.name       AS tax_name
                FROM \`${p}deals_item\` i
                LEFT JOIN \`${p}deals_unit_lang\` ul ON ul.id_unit = i.id_unit AND ul.id_lang = ${langOf(req)}
                LEFT JOIN \`${p}deals_tax_lang\`  tl ON tl.id_tax  = i.id_tax  AND tl.id_lang = ${langOf(req)}
                WHERE i.id_deal = ? AND i.active = 1
                ORDER BY i.sort_order
            `, [id]),
        ]);

        if (!deal) return res.status(404).send(req.__("deals.server.deal_not_found"));

        // Залежить від deal.id_pipeline — окремо, після Promise.all
        const [stages] = await connection_pool.query(`
            SELECT
                s.id, s.stage_type, s.probability,
                s.color_background, s.color_text,
                sl.name
            FROM \`${p}deals_stage\` s
            LEFT JOIN \`${p}deals_stage_lang\` sl ON sl.id_stage = s.id AND sl.id_lang = ${langOf(req)}
            WHERE s.id_pipeline = ? AND s.active = 1
            ORDER BY s.sort_order
        `, [deal.id_pipeline]);

        const recurChain = await require("../../controllers/deals/recurring").chain(id);
        // Можливі дублі: інші відкриті угоди того самого клієнта в цій воронці (крім ланцюжка продовжень)
        let dupDeals = [];
        if (deal && deal.id_client) {
            [dupDeals] = await connection_pool.query(
                `SELECT d.id, d.deal_number, d.title FROM \`${p}deals\` d JOIN \`${p}deals_stage\` s ON s.id = d.id_stage AND s.stage_type = 'open'
                  WHERE d.active = 1 AND d.id <> ? AND d.id_client = ? AND d.id_pipeline = ?
                    AND NOT (d.id_recur_from <=> ?) AND NOT (d.id <=> ?)
                  ORDER BY d.id DESC LIMIT 5`,
                [id, deal.id_client, deal.id_pipeline, id, deal.id_recur_from]
            );
        }
        res.render("pages/deals/view", {
            baseCurrency: await currencyLib.getBase(),
            i18n: res,
            user: req.user,
            header: { navbar: "deals" },
            data: {
                deal,
                stages,
                recurChain,
                dupDeals,
                orgPicker: {
                    options: await require("../../controllers/organizations/organizations").options(req),
                    current: deal.id_organization,
                    url: `/api/deals/${id}/organization`,
                    canEdit: require("../../controllers/authorization/authorization").hasPermission(req, dealsAccess.SLUG, "edit"),
                },
                contractPicker: await require("../../controllers/finance/contracts")
                    .pickerData(req, { entity: "deal", id, id_organization: deal.id_organization, id_client: deal.id_client, id_contract: deal.id_contract, canEdit: require("../../controllers/authorization/authorization").hasPermission(req, dealsAccess.SLUG, "edit") })
                    .catch(() => null),
                settlementInfo: await require("../../controllers/finance/settlements")
                    .infoFor(req, { id_organization: deal.id_organization, id_client: deal.id_client, currency: deal.amount_currency, id_contract: deal.id_contract })
                    .catch(() => null),
                saleCheck: await require("../../controllers/clients/sale-check")
                    .infoFor(req, { id_client: deal.id_client, id_organization: deal.id_organization })
                    .catch(() => null),
                lastActivity: lastActivity || null,
                units,
                taxes,
                activityTypes,
                activityOutcomes,
                users,
                lostReasons,
                itemTypes,
                items: dealItems,
            }
        });

    } catch (error) {
        logging.error("Error rendering deal page:", error);
        res.status(500).send("Internal Server Error");
    }
});

// ============================================================
// ВОРОНКА (дошка стадій) І ПРОГНОЗ (controllers/deals/forecast.js)
// ============================================================
const forecastLib = require("../../controllers/deals/forecast");
router.get("/deals/board/", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.boardPage), async (req, res, next) => {
    try {
        const idLang = req.user.id_lang || 1;
        const [pipelines, managers] = await Promise.all([forecastLib.pipelines(idLang), forecastLib.managers()]);
        res.render("pages/deals/board", {
            i18n: req,
            user: req.user,
            header: { navbar: "deals" },
            pipelines,
            managers,
            baseCurrency: currencyLib.BASE_CURRENCY,
            tab: ["forecast", "lost"].includes(req.query.tab) ? req.query.tab : "board",
        });
    } catch (e) {
        next(e);
    }
});
router.post("/api/deals/board", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.board), async (req, res) => {
    try {
        res.json({ ok: true, ...(await forecastLib.board(ownOnly(req), req.user.id_lang || 1)) });
    } catch (error) {
        sendError(res, error);
    }
});
router.post("/api/deals/forecast", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.forecast), async (req, res) => {
    try {
        res.json({ ok: true, ...(await forecastLib.forecast(ownOnly(req), req.user.id_lang || 1)) });
    } catch (error) {
        sendError(res, error);
    }
});

// Регулярний дохід (повторювані угоди): MRR, ARR, продовження, відтік (controllers/deals/recurring.js)
router.post("/api/deals/mrr", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.mrr), async (req, res) => {
    try {
        res.json({ ok: true, ...(await require("../../controllers/deals/recurring").summary(ownOnly(req), dealsAccess.scope(req, "d"))) });
    } catch (error) {
        sendError(res, error);
    }
});

// Період повторюваної угоди
router.post("/api/deals/:id/recurring", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.recurring), async (req, res) => {
    try {
        res.json(await require("../../controllers/deals/recurring").save(parseInt(req.params.id, 10), req.body || {}));
    } catch (error) {
        sendError(res, error);
    }
});

router.post("/api/deals/forecast/managers", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.mrr), async (req, res) => {
    try {
        res.json({ ok: true, rows: await forecastLib.byManager(ownOnly(req)) });
    } catch (error) {
        sendError(res, error);
    }
});

router.post("/api/deals/lost", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.mrr), async (req, res) => {
    try {
        res.json({ ok: true, ...(await forecastLib.lost(ownOnly(req), req.user.id_lang || 1)) });
    } catch (error) {
        sendError(res, error);
    }
});

router.post("/api/deals/deals-list", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.empty), async (req, res) => {
    try {
        const sc = dealsAccess.scope(req, "d");
        const p = configDatabase.prefix;

        const [rows] = await connection_pool.query(`
            SELECT
                -- Основні поля угоди
                d.id,
                d.title,
                d.deal_number,
                d.amount_final,
                d.amount_currency,
                d.probability,
                d.forecast_category,
                d.date_close_plan,
                d.date_next_action,
                d.is_rotting,
                d.rotting_days,
                d.date_add,
                d.date_edit,

                -- Стадія
                d.id_stage,
                sl.name                 AS stage_name,
                s.color_background      AS stage_color_background,
                s.color_text            AS stage_color_text,
                s.stage_type,
                s.probability           AS stage_probability,

                -- Воронка
                d.id_pipeline,
                pl.name                 AS pipeline_name,
                pip.color               AS pipeline_color,

                -- Тип угоди
                tl.name                 AS deal_type_name,

                -- Джерело
                srcl.name               AS source_name,

                -- Клієнт
                d.id_client,
                cl.display_name         AS client_name,

                -- Відповідальний менеджер
                d.id_user,
                CONCAT_WS(' ',
                    u.last_name,
                    u.first_name
                )                       AS user_name,

                -- Конкурент
                d.competitor_name

            FROM \`${p}deals\` d

            -- Стадія
            LEFT JOIN \`${p}deals_stage\` s
                ON s.id = d.id_stage
            LEFT JOIN \`${p}deals_stage_lang\` sl
                ON sl.id_stage = d.id_stage
                AND sl.id_lang = ${langOf(req)}

            -- Воронка
            LEFT JOIN \`${p}deals_pipeline\` pip
                ON pip.id = d.id_pipeline
            LEFT JOIN \`${p}deals_pipeline_lang\` pl
                ON pl.id_pipeline = d.id_pipeline
                AND pl.id_lang = ${langOf(req)}

            -- Тип угоди
            LEFT JOIN \`${p}deals_type\` t
                ON t.id = d.id_deal_type
            LEFT JOIN \`${p}deals_type_lang\` tl
                ON tl.id_deal_type = d.id_deal_type
                AND tl.id_lang = ${langOf(req)}

            -- Джерело
            LEFT JOIN \`${p}deals_source\` src
                ON src.id = d.id_source
            LEFT JOIN \`${p}deals_source_lang\` srcl
                ON srcl.id_source = d.id_source
                AND srcl.id_lang = ${langOf(req)}

            -- Клієнт
            LEFT JOIN \`${p}clients\` cl
                ON cl.id = d.id_client

            -- Менеджер
            LEFT JOIN \`${p}users\` u
                ON u.id = d.id_user

            WHERE d.active = 1${sc ? " AND " + sc.sql : ""}

            ORDER BY d.date_add DESC
        `, sc ? sc.params : []);

        res.status(200).json(rows);

    } catch (error) {
        logging.error("deals-list query error:", error);
        res.status(500).json({ error: req.__("deals.server.server") });
    }
});

const p = configDatabase.prefix;

// ============================================================
// ПОЗИЦІЇ УГОДИ
// ============================================================
router.post("/api/deals/:id/items", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.id), async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const [items] = await connection_pool.query(`
            SELECT
                i.*,
                (SELECT pr.type FROM \`${p}products\` pr WHERE pr.id = i.id_product) AS product_type,
                itl.name      AS item_type_name,
                ul.name_short AS unit_short,
                tl.name       AS tax_name
            FROM \`${p}deals_item\` i
            LEFT JOIN \`${p}deals_item_type_lang\` itl ON itl.id_item_type = i.id_item_type AND itl.id_lang = ${langOf(req)}
            LEFT JOIN \`${p}deals_unit_lang\`       ul  ON ul.id_unit       = i.id_unit      AND ul.id_lang  = 1
            LEFT JOIN \`${p}deals_tax_lang\`         tl  ON tl.id_tax        = i.id_tax       AND tl.id_lang  = 1
            WHERE i.id_deal = ? AND i.active = 1
            ORDER BY i.sort_order
        `, [id]);
        res.json(items);
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ============================================================
// ЗАВДАННЯ — спільна таблиця задач (controllers/projects/ref-tasks.js, ref_type = 'deal')
// ============================================================
const refTasks = require("../../controllers/projects/ref-tasks");
const taskErr = (req, res, error) => {
    if (!error.status) logging.error(error);
    res.status(error.status || 500).json({ error: error.status ? req.__(error.message) : "Server error" });
};
const meOf = (req) => req.user.userId || req.user.id;

// Задачі угоди (той самий список і для вкладки активностей)
for (const path of ["/api/deals/:id/activities", "/api/deals/:id/tasks"]) {
    router.post(path, authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.id), async (req, res) => {
        try {
            res.json(await refTasks.listFor("deal", parseInt(req.params.id, 10), meOf(req)));
        } catch (error) {
            taskErr(req, res, error);
        }
    });
}

// Додати завдання
router.post("/api/deals/:id/tasks/add", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.taskAdd), async (req, res) => {
    try {
        res.json(await refTasks.add("deal", parseInt(req.params.id, 10), req.body || {}, meOf(req)));
    } catch (error) {
        taskErr(req, res, error);
    }
});

// Редагувати завдання
router.post("/api/deals/:id/tasks/:taskId/edit", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.taskEdit), async (req, res) => {
    try {
        res.json(await refTasks.edit("deal", parseInt(req.params.id, 10), parseInt(req.params.taskId, 10), req.body || {}));
    } catch (error) {
        taskErr(req, res, error);
    }
});

// Виконати / скасувати завдання (toggle)
router.post("/api/deals/:id/tasks/:taskId/toggle", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.taskToggle), async (req, res) => {
    try {
        const done = req.body.done == 1 || req.body.done === true;
        res.json(await refTasks.toggle("deal", parseInt(req.params.id, 10), parseInt(req.params.taskId, 10), done));
    } catch (error) {
        taskErr(req, res, error);
    }
});

// Видалити завдання
router.post("/api/deals/:id/tasks/:taskId/delete", authorizationControllers.isAuthenticated, dealsAccess.need("delete"), validate(vr.task), async (req, res) => {
    try {
        res.json(await refTasks.remove("deal", parseInt(req.params.id, 10), parseInt(req.params.taskId, 10)));
    } catch (error) {
        taskErr(req, res, error);
    }
});


// ============================================================
// ФАЙЛИ
// ============================================================
router.post("/api/deals/:id/files", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.id), async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const [files] = await connection_pool.query(`
            SELECT
                f.*,
                cl.name                  AS category_name,
                CONCAT_WS(' ', u.last_name, u.first_name) AS user_name
            FROM \`${p}deals_file\` f
            LEFT JOIN \`${p}deals_file_category\`      c  ON c.id          = f.id_category
            LEFT JOIN \`${p}deals_file_category_lang\` cl ON cl.id_category = f.id_category AND cl.id_lang = ${langOf(req)}
            LEFT JOIN \`${p}users\`                    u  ON u.id          = f.id_user
            WHERE f.id_deal = ? AND f.active = 1
            ORDER BY f.date_add DESC
        `, [id]);
        res.json(files);
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ============================================================
// ІСТОРІЯ ЗМІН
// ============================================================
router.post("/api/deals/:id/history", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.id), async (req, res) => {
    try {
        const id   = parseInt(req.params.id);
        const lang = req.getLocale() === 'uk' ? 1 : 2;

        const [history] = await connection_pool.query(`
            SELECT
                l.*,
                CONCAT_WS(' ', u.last_name, u.first_name) AS user_name,

                -- Переклад action (зі статичного i18n — передамо окремо)
                -- Переклад entity_type (зі статичного i18n — передамо окремо)
                -- Переклад field_name (зі статичного i18n — передамо окремо)

                -- Динамічні значення: стадії
                sl_old.name   AS stage_old_name,
                sl_new.name   AS stage_new_name,

                -- Динамічні значення: причина програшу
                lrl_old.name  AS lost_reason_old_name,
                lrl_new.name  AS lost_reason_new_name,

                -- Динамічні значення: менеджер
                CONCAT_WS(' ', u_old.last_name, u_old.first_name) AS user_old_name,
                CONCAT_WS(' ', u_new.last_name, u_new.first_name) AS user_new_name

            FROM \`${p}deals_audit_log\` l
            LEFT JOIN \`${p}users\` u ON u.id = l.id_user

            -- Стадії old/new
            LEFT JOIN \`${p}deals_stage_lang\` sl_old
                ON sl_old.id_stage = l.value_old AND l.field_name = 'id_stage' AND sl_old.id_lang = ?
            LEFT JOIN \`${p}deals_stage_lang\` sl_new
                ON sl_new.id_stage = l.value_new AND l.field_name = 'id_stage' AND sl_new.id_lang = ?

            -- Причина програшу old/new
            LEFT JOIN \`${p}deals_lost_reason_lang\` lrl_old
                ON lrl_old.id_lost_reason = l.value_old AND l.field_name = 'id_lost_reason' AND lrl_old.id_lang = ?
            LEFT JOIN \`${p}deals_lost_reason_lang\` lrl_new
                ON lrl_new.id_lost_reason = l.value_new AND l.field_name = 'id_lost_reason' AND lrl_new.id_lang = ?

            -- Менеджер old/new
            LEFT JOIN \`${p}users\` u_old
                ON u_old.id = l.value_old AND l.field_name = 'id_user'
            LEFT JOIN \`${p}users\` u_new
                ON u_new.id = l.value_new AND l.field_name = 'id_user'

            WHERE l.id_entity = ?
              AND l.entity_type IN ('deal','quote','contract','invoice','act','activity','task')
            ORDER BY l.date_add DESC
            LIMIT 200
        `, [lang, lang, lang, lang, id]);

        // Переклади статичних полів через i18n
        const t = (key) => req.__(key) || key;

        const result = history.map(row => {
            // Визначаємо value_old_label і value_new_label
            let value_old_label = row.value_old;
            let value_new_label = row.value_new;

            if (row.field_name === 'id_stage') {
                value_old_label = row.stage_old_name     || row.value_old;
                value_new_label = row.stage_new_name     || row.value_new;
            } else if (row.field_name === 'id_lost_reason') {
                value_old_label = row.lost_reason_old_name || row.value_old;
                value_new_label = row.lost_reason_new_name || row.value_new;
            } else if (row.field_name === 'id_user') {
                value_old_label = row.user_old_name      || row.value_old;
                value_new_label = row.user_new_name      || row.value_new;
            } else if (row.field_name === 'probability') {
                value_old_label = row.value_old ? row.value_old + '%' : null;
                value_new_label = row.value_new ? row.value_new + '%' : null;
            }

            return {
                ...row,
                action_label:      t('audit.action.' + row.action),
                entity_label:      t('audit.entity.' + row.entity_type),
                field_label:       row.field_name ? t('audit.field.' + row.field_name) : null,
                value_old_label,
                value_new_label,
            };
        });

        res.json(result);
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ============================================================
// ЗМІНА СТАДІЇ
// ============================================================
// Пошук клієнта для угоди — з правом зміни угод, без окремого права на розділ "Клієнти"
router.post("/api/deals/clients/search", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.clientSearch), async (req, res) => {
    try {
        res.json(await require("../../controllers/clients/queries").search((req.body || {}).q || ""));
    } catch (err) {
        logging.error(err);
        res.status(500).json({ ok: false, error: req.__("common.server_error") });
    }
});

// Клієнт угоди: прив'язати картку клієнта або відв'язати (id_client = null)
// Організація угоди
router.post("/api/deals/:id/organization", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.organization), async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const r = await require("../../controllers/organizations/organizations").assign("deal", id, req.body.id_organization, req);
        if (!r) return res.status(404).json({ ok: false, error: req.__("srv.not_found") });
        if (Number(r.from) !== Number(r.to))
            await connection_pool.query(
                `INSERT INTO \`${p}deals_audit_log\` (id_user, user_name, user_ip, entity_type, id_entity, action, field_name, value_old, value_new, description, date_add)
                 VALUES (?, ?, ?, 'deal', ?, 'update', 'id_organization', ?, ?, ?, NOW())`,
                [req.user.id, userName(req), req.ip, id, r.from, r.to, T("srv.deal_organization_changed")]
            ).catch((e) => logging.error(e));
        res.json({ ok: true });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ ok: false, error: req.__(err.message) });
        logging.error(err);
        res.status(500).json({ ok: false, error: req.__("common.server_error") });
    }
});

router.post("/api/deals/:id/client", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.client), async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const idClient = req.body.id_client || null;
        const [[deal]] = await connection_pool.query(`SELECT id, id_client FROM \`${p}deals\` WHERE id = ? AND active = 1`, [id]);
        if (!deal) return res.status(404).json({ ok: false, error: req.__("srv.not_found") });
        let client = null;
        if (idClient) {
            [[client]] = await connection_pool.query(
                `SELECT id, display_name FROM \`${p}clients\` WHERE id = ? AND deleted_at IS NULL AND id_merged_into IS NULL`, [idClient]);
            if (!client) return res.status(400).json({ ok: false, error: req.__("srv.not_found") });
        }
        await connection_pool.query(`UPDATE \`${p}deals\` SET id_client = ?, date_edit = NOW() WHERE id = ?`, [idClient, id]);
        await connection_pool.query(
            `INSERT INTO \`${p}deals_audit_log\` (id_user, user_name, user_ip, entity_type, id_entity, action, field_name, value_old, value_new, description, date_add)
             VALUES (?, ?, ?, 'deal', ?, 'update', 'id_client', ?, ?, ?, NOW())`,
            [req.user.id, userName(req), req.ip, id, deal.id_client, idClient, T("srv.deal_client_changed")]
        ).catch((e) => logging.error(e));
        res.json({ ok: true, client });
    } catch (err) {
        logging.error(err);
        res.status(500).json({ ok: false, error: req.__("common.server_error") });
    }
});

router.post("/api/deals/:id/stage", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.stage), async (req, res) => {
    try {
        const r = await dealItems.changeStage(parseInt(req.params.id, 10), req.body || {}, req.user, req.ip);
        res.json({ ok: true, warnings: r.warnings });
    } catch (error) {
        sendError(res, error);
    }
});


// ============================================================
// ПОЗИЦІЇ УГОДИ
// ============================================================

// Додати позицію
router.post("/api/deals/:id/items/add", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.itemAdd), async (req, res) => {
    try {
        const r = await dealItems.save(parseInt(req.params.id, 10), null, req.body || {}, req.user.id);
        res.json({ ok: true, id: r.id, warnings: r.warnings });
    } catch (error) {
        sendError(res, error);
    }
});

router.post("/api/deals/:id/items/:itemId/edit", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.itemEdit), async (req, res) => {
    try {
        const r = await dealItems.save(parseInt(req.params.id, 10), parseInt(req.params.itemId, 10), req.body || {}, req.user.id);
        res.json({ ok: true, id: r.id, warnings: r.warnings });
    } catch (error) {
        sendError(res, error);
    }
});

router.post("/api/deals/:id/items/:itemId/delete", authorizationControllers.isAuthenticated, dealsAccess.need("delete"), validate(vr.item), async (req, res) => {
    try {
        const r = await dealItems.remove(parseInt(req.params.id, 10), parseInt(req.params.itemId, 10), req.user.id);
        res.json({ ok: true, warnings: r.warnings });
    } catch (error) {
        sendError(res, error);
    }
});

// ============================================================
// АКТИВНОСТІ
// ============================================================

// Додати активність
router.post("/api/deals/:id/activities/add", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.activityAdd), async (req, res) => {
    try {
        const id_deal = parseInt(req.params.id);
        const userId = req.user.id;
        const {
            id_activity_type, id_outcome,
            subject, description, result, next_step,
            date_plan, duration_minutes,
            location, location_url,
            reminder, reminder_minutes,
            status, priority, is_private
        } = req.body;

        await connection_pool.query(`
            INSERT INTO \`${p}deals_activity\`
                (id_activity_type, id_outcome,
                 id_deal,
                 id_user, id_user_creator,
                 subject, description, result, next_step,
                 date_plan, duration_minutes,
                 location, location_url,
                 reminder, reminder_minutes, reminder_sent,
                 status, priority, is_private,
                 active, date_add, date_edit)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1, NOW(), NOW())
        `, [
            id_activity_type, id_outcome || null,
            id_deal,
            userId, userId,
            subject || null, description || null, result || null, next_step || null,
            date_plan, duration_minutes || null,
            location || null, location_url || null,
            reminder ? 1 : 0, reminder_minutes || null,
            status || 'planned', priority || 2, is_private ? 1 : 0
        ]);

        // Audit log
        await connection_pool.query(`
            INSERT INTO \`${p}deals_audit_log\`
                (id_user, user_name, user_ip, entity_type, id_entity, action, description, date_add)
            VALUES (?, ?, ?, 'deal', ?, 'create', ?, NOW())
        `, [userId, userName(req), req.ip, id_deal, T("srv.deal_act_added")]);

        res.json({ ok: true });
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// Редагувати активність
router.post("/api/deals/:id/activities/:actId/edit", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.activityEdit), async (req, res) => {
    try {
        const actId = parseInt(req.params.actId);
        const {
            id_activity_type, id_outcome,
            subject, description, result, next_step,
            date_plan, duration_minutes,
            location, location_url,
            reminder, reminder_minutes,
            status, priority, is_private
        } = req.body;

        await connection_pool.query(`
            UPDATE \`${p}deals_activity\` SET
                id_activity_type = ?, id_outcome = ?,
                subject          = ?, description    = ?,
                result           = ?, next_step      = ?,
                date_plan        = ?, duration_minutes = ?,
                location         = ?, location_url   = ?,
                reminder         = ?, reminder_minutes = ?,
                status           = ?, priority        = ?,
                is_private       = ?, date_edit       = NOW()
            WHERE id = ?
        `, [
            id_activity_type, id_outcome || null,
            subject || null, description || null,
            result || null, next_step || null,
            date_plan, duration_minutes || null,
            location || null, location_url || null,
            reminder ? 1 : 0, reminder_minutes || null,
            status || 'planned', priority || 2,
            is_private ? 1 : 0,
            actId
        ]);

        res.json({ ok: true });
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// Видалити активність
router.post("/api/deals/:id/activities/:actId/delete", authorizationControllers.isAuthenticated, dealsAccess.need("delete"), validate(vr.activity), async (req, res) => {
    try {
        const actId = parseInt(req.params.actId);
        await connection_pool.query(
            `UPDATE \`${p}deals_activity\` SET active = 0, date_edit = NOW() WHERE id = ?`,
            [actId]
        );
        res.json({ ok: true });
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});


// ============================================================
// ФАЙЛИ
// ============================================================

// Видалити файл
router.post("/api/deals/:id/files/:fileId/delete", authorizationControllers.isAuthenticated, dealsAccess.need("delete"), validate(vr.file), async (req, res) => {
    try {
        const fileId = parseInt(req.params.fileId);
        await connection_pool.query(
            `UPDATE \`${p}deals_file\` SET active = 0, date_edit = NOW() WHERE id = ?`,
            [fileId]
        );
        res.json({ ok: true });
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// Ручна зміна ймовірності
router.post("/api/deals/:id/probability", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.probability), async (req, res) => {
    try {
        const id             = parseInt(req.params.id);
        const userId         = req.user.id;
        const newProbability = parseInt(req.body.probability);

        if (isNaN(newProbability) || newProbability < 0 || newProbability > 100) {
            return res.status(400).json({ error: req.__("deals.server.bad_value") });
        }

        // Поточне значення
        const [[deal]] = await connection_pool.query(
            `SELECT probability FROM \`${p}deals\` WHERE id = ? LIMIT 1`, [id]
        );
        if (!deal) return res.status(404).json({ error: "Not found" });

        // Якщо не змінилось — нічого не робимо
        if (deal.probability === newProbability) {
            return res.json({ ok: true, changed: false });
        }

        // Оновлюємо
        await connection_pool.query(`
            UPDATE \`${p}deals\` SET
                probability          = ?,
                probability_override = 1,
                amount_weighted      = amount_final * ? / 100,
                date_edit            = NOW()
            WHERE id = ?
        `, [newProbability, newProbability, id]);

        // Audit log
        await connection_pool.query(`
            INSERT INTO \`${p}deals_audit_log\`
                (id_user, user_name, user_ip, entity_type, id_entity, action, field_name, value_old, value_new, description, date_add)
            VALUES (?, ?, ?, 'deal', ?, 'update', 'probability', ?, ?, ?, NOW())
        `, [
            userId,
            userName(req),
            req.ip,
            id,
            deal.probability,
            newProbability,
            T("srv.deal_prob_manual"),
        ]);

        res.json({ ok: true, changed: true, probability: newProbability });
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ============================================================
// СТВОРИТИ НОВУ УГОДУ (порожню) — миттєвий редирект на /deals/:id
// ============================================================
router.post("/api/deals/add", authorizationControllers.isAuthenticated, dealsAccess.need("add"), validate(vr.empty), async (req, res) => {
    try {
        const userId = req.user.id;

        // Перша воронка за sort_order
        const [[pipeline]] = await connection_pool.query(
            `SELECT id FROM \`${p}deals_pipeline\` WHERE active = 1 ORDER BY sort_order LIMIT 1`
        );
        if (!pipeline) return res.status(400).json({ error: req.__("deals.server.no_pipeline") });

        // Перша стадія цієї воронки
        const [[stage]] = await connection_pool.query(
            `SELECT id, probability FROM \`${p}deals_stage\` WHERE id_pipeline = ? AND active = 1 ORDER BY sort_order LIMIT 1`,
            [pipeline.id]
        );
        if (!stage) return res.status(400).json({ error: req.__("deals.server.no_stage") });

        // Генеруємо номер угоди <префікс>-2026-0001 (префікс — deals.server.number_prefix)
        const year = new Date().getFullYear();
        const [[lastDeal]] = await connection_pool.query(
            `SELECT deal_number FROM \`${p}deals\`
             WHERE deal_number LIKE ? ORDER BY id DESC LIMIT 1`,
            [`${tSys("deals.server.number_prefix")}-${year}-%`]
        );
        let nextNum = 1;
        if (lastDeal && lastDeal.deal_number) {
            const parts = lastDeal.deal_number.split('-');
            nextNum = (parseInt(parts[2]) || 0) + 1;
        }
        const dealNumber = `${tSys("deals.server.number_prefix")}-${year}-${String(nextNum).padStart(4, '0')}`;

        // Створюємо угоду
        const [result] = await connection_pool.query(`
            INSERT INTO \`${p}deals\`
                (id_organization, id_pipeline, id_stage, id_user, id_user_creator,
                 title, deal_number, probability,
                 amount_currency, forecast_category,
                 active, date_add, date_edit)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pipeline', 1, NOW(), NOW())
        `, [
            await require("../../controllers/organizations/organizations").resolveFor(req, req.body && req.body.id_organization), pipeline.id, stage.id, userId, userId,
            req.__("deals.server.new_deal"), dealNumber, stage.probability, await currencyLib.getBase()
        ]);

        const id_deal = result.insertId;

        // Audit log
        await connection_pool.query(`
            INSERT INTO \`${p}deals_audit_log\`
                (id_user, user_name, user_ip, entity_type, id_entity, action, description, date_add)
            VALUES (?, ?, ?, 'deal', ?, 'create', ?, NOW())
        `, [
            userId,
            userName(req),
            req.ip,
            id_deal,
            T("srv.deal_created"),
        ]);
        require("../../controllers/automation/engine").emit("deals", "created", id_deal);

        res.json({ ok: true, id: id_deal });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ ok: false, error: req.__(error.message) });
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ============================================================
// КАЛЕНДАР УГОДИ
// ============================================================

// ------------------------------------------------------------
// Події для FullCalendar (у видимому діапазоні дат)
// ------------------------------------------------------------
router.post("/api/deals/:id/calendar/events", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.events), async (req, res) => {
    try {
        const p = configDatabase.prefix;
        const id_deal = parseInt(req.params.id);
        const userId = req.user.id;
        const { start, end } = req.body;

        const [events] = await connection_pool.query(`
            SELECT
                ce.id,
                ce.title,
                ce.description,
                ce.date_start,
                ce.date_end,
                ce.all_day,
                ce.priority,
                ce.status,
                ce.visibility_type,
                ce.reminder,
                ce.reminder_minutes,
                ce.id_event_type,
                ce.id_user_creator,
                et.code                  AS type_code,
                et.icon                  AS type_icon,
                et.color                 AS type_color,
                etl.name                 AS type_name,
                CONCAT_WS(' ', uc.last_name, uc.first_name) AS creator_name
            FROM \`${p}deals_calendar_events\` ce
            LEFT JOIN \`${p}deals_calendar_event_type\`      et  ON et.id  = ce.id_event_type
            LEFT JOIN \`${p}deals_calendar_event_type_lang\` etl ON etl.id_event_type = ce.id_event_type AND etl.id_lang = ${langOf(req)}
            LEFT JOIN \`${p}users\`                          uc  ON uc.id  = ce.id_user_creator
            WHERE ce.id_deal = ?
              AND ce.active = 1
              AND ce.date_start <= ?
              AND ce.date_end   >= ?
              AND ${calendarVisibilitySql(userId)}
            ORDER BY ce.date_start ASC
        `, [id_deal, end, start]);

        // Формат, який розуміє FullCalendar напряму
        const formatted = events.map(e => ({
            id: e.id,
            title: e.title,
            start: e.date_start,
            end: e.date_end,
            allDay: !!e.all_day,
            backgroundColor: e.type_color || '#6c757d',
            borderColor: e.type_color || '#6c757d',
            extendedProps: {
                description: e.description,
                status: e.status,
                priority: e.priority,
                visibility_type: e.visibility_type,
                type_name: e.type_name,
                type_icon: e.type_icon,
                creator_name: e.creator_name,
                reminder: e.reminder,
                reminder_minutes: e.reminder_minutes,
                id_event_type: e.id_event_type
            }
        }));

        res.json(formatted);
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ------------------------------------------------------------
// Повний список подій для Tabulator (таб "Календар")
// ------------------------------------------------------------
router.post("/api/deals/:id/calendar/events/list", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.id), async (req, res) => {
    try {
        const p = configDatabase.prefix;
        const id_deal = parseInt(req.params.id);
        const userId = req.user.id;

        const [events] = await connection_pool.query(`
            SELECT
                ce.*,
                etl.name                 AS type_name,
                et.icon                  AS type_icon,
                et.color                 AS type_color,
                CONCAT_WS(' ', uc.last_name, uc.first_name) AS creator_name,
                (
                    SELECT GROUP_CONCAT(CONCAT_WS(' ', u2.last_name, u2.first_name) SEPARATOR ', ')
                    FROM \`${p}deals_calendar_event_users\` ceu
                    LEFT JOIN \`${p}users\` u2 ON u2.id = ceu.id_user
                    WHERE ceu.id_event = ce.id
                ) AS custom_users_names
            FROM \`${p}deals_calendar_events\` ce
            LEFT JOIN \`${p}deals_calendar_event_type\`      et  ON et.id = ce.id_event_type
            LEFT JOIN \`${p}deals_calendar_event_type_lang\` etl ON etl.id_event_type = ce.id_event_type AND etl.id_lang = ${langOf(req)}
            LEFT JOIN \`${p}users\`                          uc  ON uc.id = ce.id_user_creator
            WHERE ce.id_deal = ?
              AND ce.active = 1
              AND ${calendarVisibilitySql(userId)}
            ORDER BY ce.date_start DESC
        `, [id_deal]);

        res.json(events);
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ------------------------------------------------------------
// Отримати одну подію (для відкриття модалки редагування)
// ------------------------------------------------------------
router.post("/api/deals/:id/calendar/events/:eventId", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.event), async (req, res) => {
    try {
        const p = configDatabase.prefix;
        const eventId = parseInt(req.params.eventId);

        const [[event]] = await connection_pool.query(`
            SELECT * FROM \`${p}deals_calendar_events\` WHERE id = ? AND active = 1
        `, [eventId]);

        if (!event) return res.status(404).json({ error: "Not found" });

        const [customUsers] = await connection_pool.query(`
            SELECT id_user FROM \`${p}deals_calendar_event_users\` WHERE id_event = ?
        `, [eventId]);

        event.custom_user_ids = customUsers.map(u => u.id_user);

        res.json(event);
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ------------------------------------------------------------
// Додати подію
// ------------------------------------------------------------
router.post("/api/deals/:id/calendar/events/add", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.eventAdd), async (req, res) => {
    try {
        const p = configDatabase.prefix;
        const id_deal = parseInt(req.params.id);
        const userId = req.user.id;
        const {
            id_event_type, title, description,
            date_start, date_end, all_day,
            priority, status,
            visibility_type, custom_user_ids,
            reminder, reminder_minutes
        } = req.body;

        if (!title || !date_start || !date_end) {
            return res.status(400).json({ error: req.__("deals.server.required_fields") });
        }

        const [result] = await connection_pool.query(`
            INSERT INTO \`${p}deals_calendar_events\`
                (id_deal, id_event_type, title, description,
                 date_start, date_end, all_day,
                 priority, status, visibility_type,
                 reminder, reminder_minutes,
                 id_user_creator, active, date_add, date_edit)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW())
        `, [
            id_deal, id_event_type || null, title, description || null,
            date_start, date_end, all_day ? 1 : 0,
            priority || 2, status || 'planned', visibility_type || 'all',
            reminder ? 1 : 0, reminder_minutes || 30,
            userId
        ]);

        const eventId = result.insertId;

        // Якщо visibility_type === 'custom' — записуємо учасників
        if (visibility_type === 'custom' && Array.isArray(custom_user_ids) && custom_user_ids.length) {
            const values = custom_user_ids.map(uid => [eventId, parseInt(uid)]);
            await connection_pool.query(`
                INSERT INTO \`${p}deals_calendar_event_users\` (id_event, id_user, reminder_sent, date_add)
                VALUES ${values.map(() => '(?, ?, 0, NOW())').join(', ')}
            `, values.flat());
        }

        // Audit log
        await connection_pool.query(`
            INSERT INTO \`${p}deals_audit_log\`
                (id_user, user_name, user_ip, entity_type, id_entity, action, description, date_add)
            VALUES (?, ?, ?, 'deal', ?, 'create', ?, NOW())
        `, [userId, userName(req), req.ip, id_deal, T("srv.deal_event_added")]);

        res.json({ ok: true, id: eventId });
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ------------------------------------------------------------
// Редагувати подію
// ------------------------------------------------------------
router.post("/api/deals/:id/calendar/events/:eventId/edit", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.eventEdit), async (req, res) => {
    try {
        const p = configDatabase.prefix;
        const eventId = parseInt(req.params.eventId);
        const userId = req.user.id;
        const {
            id_event_type, title, description,
            date_start, date_end, all_day,
            priority, status,
            visibility_type, custom_user_ids,
            reminder, reminder_minutes
        } = req.body;

        if (!title || !date_start || !date_end) {
            return res.status(400).json({ error: req.__("deals.server.required_fields") });
        }

        await connection_pool.query(`
            UPDATE \`${p}deals_calendar_events\` SET
                id_event_type    = ?,
                title            = ?,
                description      = ?,
                date_start       = ?,
                date_end         = ?,
                all_day          = ?,
                priority         = ?,
                status           = ?,
                visibility_type  = ?,
                reminder         = ?,
                reminder_minutes = ?,
                date_edit        = NOW()
            WHERE id = ?
        `, [
            id_event_type || null, title, description || null,
            date_start, date_end, all_day ? 1 : 0,
            priority || 2, status || 'planned', visibility_type || 'all',
            reminder ? 1 : 0, reminder_minutes || 30,
            eventId
        ]);

        // Завжди перебудовуємо список учасників: видалити старе, вставити нове
        await connection_pool.query(`
            DELETE FROM \`${p}deals_calendar_event_users\` WHERE id_event = ?
        `, [eventId]);

        if (visibility_type === 'custom' && Array.isArray(custom_user_ids) && custom_user_ids.length) {
            const values = custom_user_ids.map(uid => [eventId, parseInt(uid)]);
            await connection_pool.query(`
                INSERT INTO \`${p}deals_calendar_event_users\` (id_event, id_user, reminder_sent, date_add)
                VALUES ${values.map(() => '(?, ?, 0, NOW())').join(', ')}
            `, values.flat());
        }

        res.json({ ok: true });
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ------------------------------------------------------------
// Перенесення/зміна тривалості події (drag&drop / resize у FullCalendar)
// ------------------------------------------------------------
router.post("/api/deals/:id/calendar/events/:eventId/reschedule", authorizationControllers.isAuthenticated, dealsAccess.need("edit"), validate(vr.reschedule), async (req, res) => {
    try {
        const p = configDatabase.prefix;
        const eventId = parseInt(req.params.eventId);
        const { date_start, date_end } = req.body;

        if (!date_start || !date_end) {
            return res.status(400).json({ error: req.__("deals.server.dates_required") });
        }

        await connection_pool.query(`
            UPDATE \`${p}deals_calendar_events\`
            SET date_start = ?, date_end = ?, date_edit = NOW()
            WHERE id = ?
        `, [date_start, date_end, eventId]);

        res.json({ ok: true });
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ------------------------------------------------------------
// Видалити подію (soft delete)
// ------------------------------------------------------------
router.post("/api/deals/:id/calendar/events/:eventId/delete", authorizationControllers.isAuthenticated, dealsAccess.need("delete"), validate(vr.event), async (req, res) => {
    try {
        const p = configDatabase.prefix;
        const eventId = parseInt(req.params.eventId);

        await connection_pool.query(`
            UPDATE \`${p}deals_calendar_events\` SET active = 0, date_edit = NOW() WHERE id = ?
        `, [eventId]);

        res.json({ ok: true });
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// ------------------------------------------------------------
// Типи подій календаря (для select у модалці)
// ------------------------------------------------------------
router.post("/api/deals/:id/calendar/event-types", authorizationControllers.isAuthenticated, dealsAccess.need("view"), validate(vr.id), async (req, res) => {
    try {
        const p = configDatabase.prefix;

        const [types] = await connection_pool.query(`
            SELECT t.id, t.color, t.icon, tl.name
            FROM \`${p}deals_calendar_event_type\` t
            LEFT JOIN \`${p}deals_calendar_event_type_lang\` tl
                ON tl.id_event_type = t.id AND tl.id_lang = ${langOf(req)}
            WHERE t.active = 1
            ORDER BY t.sort_order
        `);

        res.json(types);
    } catch (error) {
        logging.error(error);
        res.status(500).json({ error: "Server error" });
    }
});

// END POST

module.exports = router;