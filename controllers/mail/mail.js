"use strict";
const { isEmail } = require("../../helpers/security");

const nodemailer = require("nodemailer");
const config     = require("../../config/config");
const configMail = config.get("configMail");
const logging    = require("../../logging/logging");
const i18n       = require("../../config/i18n/i18n");

// ─── Транспорт ───────────────────────────────────────────────────────────────
const transporter = nodemailer.createTransport({
    host:   configMail.host,
    port:   configMail.port,
    secure: configMail.secure,
    auth: {
        user: configMail.user,
        pass: configMail.pass,
    },
    tls: {
        rejectUnauthorized: false,
    },
});

const escHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Мова листа: передана явно (мова інтерфейсу того, хто дію запустив), інакше мова системи
const t = (locale, key, vars) => i18n.__({ phrase: "mail." + key, locale: locale || process.env.APP_LOCALE || "uk" }, vars || {});

// Повне ім'я користувача з req.user або рядка БД
const fullName = (u) => escHtml([u && (u.first_name || u.firstName), u && (u.last_name || u.lastName)].filter(Boolean).join(" "));

const BTN = "display:inline-block; padding:12px 28px; background:#0d6efd; color:#fff; text-decoration:none; font-size:15px;";
const NOTE = "margin-top:24px; color:#888; font-size:12px;";
const wrap = (body) => `
    <div style="font-family:Arial,sans-serif; max-width:600px; margin:0 auto;">
        <h2 style="color:#0d6efd;">Growth Contour</h2>
        ${body}
    </div>
`;
const from = () => `"${configMail.from_name}" <${configMail.from_email}>`;

/**
 * Інвайт — юзер сам заповнить дані і пароль.
 */
async function sendInviteEmail(email, token, invitedBy, locale) {
    try {
        const configServer = config.get("configServer");
        const link = `${configServer.url}/register/${token}`;

        await transporter.sendMail({
            from:    from(),
            to:      email,
            subject: t(locale, "invite_subject"),
            html: wrap(`
                <p>${t(locale, "invite_text", { name: fullName(invitedBy) })}</p>
                <p>${t(locale, "invite_press")}</p>
                <a href="${link}" style="${BTN}">${t(locale, "invite_btn")}</a>
                <p style="${NOTE}">${t(locale, "valid_24h")}<br>${t(locale, "ignore_unexpected")}</p>
            `),
        });

    } catch (error) {
        logging.error("[sendInviteEmail]", error);
        throw error;
    }
}

/**
 * Ручне додавання — адмін вказав пароль вручну і хоче надіслати його юзеру.
 */
async function sendPasswordEmail(email, password, firstName, lastName, createdBy, locale) {
    try {
        const configServer = config.get("configServer");

        await transporter.sendMail({
            from:    from(),
            to:      email,
            subject: `${t(locale, "created_subject")} — Growth Contour`,
            html: wrap(`
                <p>${t(locale, "hello", { name: fullName({ first_name: firstName, last_name: lastName }) })}</p>
                <p>${t(locale, "created_text", { name: fullName(createdBy) })}</p>
                <table style="border-collapse:collapse; width:100%; margin-bottom:16px;">
                    <tr>
                        <td style="padding:8px; border:1px solid #dee2e6; background:#f8f9fa; width:120px;"><strong>Email</strong></td>
                        <td style="padding:8px; border:1px solid #dee2e6;">${escHtml(email)}</td>
                    </tr>
                    <tr>
                        <td style="padding:8px; border:1px solid #dee2e6; background:#f8f9fa;"><strong>${t(locale, "password")}</strong></td>
                        <td style="padding:8px; border:1px solid #dee2e6;">${escHtml(password)}</td>
                    </tr>
                </table>
                <a href="${configServer.url}/login/" style="${BTN}">${t(locale, "login_btn")}</a>
            `),
        });

    } catch (error) {
        logging.error("[sendPasswordEmail]", error);
        throw error;
    }
}

/**
 * Акаунт активовано (запрошення прийнято). Без пароля — лише факт активації і посилання на вхід.
 */
async function sendAccountActivatedEmail(email, _by, locale) {
    try {
        const configServer = config.get("configServer");
        const link = `${configServer.url}/login`;

        await transporter.sendMail({
            from:    from(),
            to:      email,
            subject: `${t(locale, "activated_subject")} — Growth Contour`,
            html: wrap(`
                <p>${t(locale, "activated_text")}</p>
                <a href="${link}" style="${BTN}">${t(locale, "login_btn")}</a>
                <p style="${NOTE}">${t(locale, "ignore_not_registered")}</p>
            `),
        });
        logging.info(`[sendAccountActivatedEmail] sent: ${email}`);
    } catch (error) {
        logging.error("[sendAccountActivatedEmail]", error);
        throw error;
    }
}

/**
 * Підтвердження нової адреси email (посилання дійсне 24 години).
 */
async function sendEmailChangeConfirm(email, token, locale) {
    const configServer = config.get("configServer");
    const link = `${configServer.url}/users/email/confirm/${token}`;

    await transporter.sendMail({
        from:    from(),
        to:      email,
        subject: `${t(locale, "confirm_subject")} — Growth Contour`,
        html: wrap(`
            <p>${t(locale, "confirm_text")}</p>
            <p>${t(locale, "confirm_press")}</p>
            <a href="${link}" style="${BTN}">${t(locale, "confirm_btn")}</a>
            <p style="${NOTE}">${t(locale, "valid_24h")}<br>${t(locale, "ignore_no_change")}</p>
        `),
    });
}

/**
 * Повідомлення на стару адресу про зміну email.
 */
async function sendEmailChangeNotice(oldEmail, newEmail, locale) {
    await transporter.sendMail({
        from:    from(),
        to:      oldEmail,
        subject: `${t(locale, "notice_subject")} — Growth Contour`,
        html: wrap(`
            <p>${t(locale, "notice_text", { email: escHtml(newEmail) })}</p>
            <p style="color:#dc3545;">${t(locale, "notice_warn")}</p>
        `),
    });
}

/**
 * Системний лист (сповіщення модулів): кілька адрес через кому, тіло — готовий текст (екранується тут).
 */
async function sendSystemEmail(to, subject, lines, link, locale) {
    const list = String(to || "").split(/[,;\s]+/).map((s) => s.trim()).filter((s) => isEmail(s));
    if (!list.length) return { skipped: true };
    const configServer = config.get("configServer");
    const url = link ? `${configServer.url}${link}` : null;
    await transporter.sendMail({
        from:    from(),
        to:      list.join(", "),
        subject: `${subject} — Growth Contour`,
        html: wrap(`
            ${(Array.isArray(lines) ? lines : [lines]).map((l) => `<p>${escHtml(String(l))}</p>`).join("")}
            ${url ? `<a href="${url}" style="${BTN}">${t(locale, "open")}</a>` : ""}
        `),
    });
    return { ok: true };
}

/**
 * Лист клієнту від імені компанії (автоматизації: перший контакт тощо): без оформлення й назви системи,
 * текст — як написано (абзаци за порожніми рядками), відповідь — на адресу пошти системи.
 */
async function sendClientEmail(to, subject, text) {
    const addr = String(to || "").trim();
    if (!isEmail(addr)) return { skipped: true };
    const html = String(text || "")
        .split(/\n{2,}/)
        .map((p) => `<p style="margin:0 0 12px">${escHtml(p).replace(/\n/g, "<br>")}</p>`)
        .join("");
    await transporter.sendMail({
        from: from(),
        to: addr,
        subject: String(subject || "").slice(0, 255),
        text: String(text || ""),
        html: `<div style="font:14px/1.5 Arial,sans-serif;color:#212529;max-width:640px">${html}</div>`,
    });
    return { ok: true };
}

module.exports = { sendClientEmail, sendInviteEmail, sendAccountActivatedEmail, sendPasswordEmail, sendEmailChangeConfirm, sendEmailChangeNotice, sendSystemEmail };
