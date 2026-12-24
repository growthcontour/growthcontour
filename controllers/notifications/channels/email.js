const nodemailer = require("nodemailer");
const config = require("../../../config/config");
const logging = require("../../../logging/logging");
const pool = require("../../../config/database/connection_pool");
const P = config.get("configDatabase").prefix;

let transport = null;
function buildTransport() {
  if (transport) return transport;
  // ⚠️ ПІДСТАВ свій транспорт з controllers/mail/mail.js, якщо він уже налаштований.
  const mail = config.get("mail") || {};
  transport = nodemailer.createTransport({
    host: mail.host,
    port: mail.port,
    secure: !!mail.secure,
    auth: mail.user ? { user: mail.user, pass: mail.pass } : undefined,
  });
  return transport;
}

async function send(job) {
  let to = job.payload && (job.payload.email || job.payload.to);
  // Адресат не вказаний явно — email самого користувача (сповіщення користувачам / групам)
  if (!to && job.userId) {
    const [[u]] = await pool.query(`SELECT email FROM ${P}users WHERE id = ?`, [job.userId]).catch(() => [[null]]);
    to = u && u.email;
  }
  const subject = (job.payload && (job.payload.subject || job.payload.title)) || "Growth Contour";
  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const html =
    (job.payload && job.payload.html) ||
    (job.payload && job.payload.message
      ? `<p><b>${esc(job.payload.title || "")}</b></p><p>${esc(job.payload.message).replace(/\n/g, "<br>")}</p>` +
        (job.payload.url ? `<p><a href="${esc(String(process.env.APP_URL || "").replace(/\/+$/, "") + job.payload.url)}">${esc(String(process.env.APP_URL || "").replace(/\/+$/, "") + job.payload.url)}</a></p>` : "")
      : "");

  if (!to || !html) return { skipped: true };

  try {
    const info = await buildTransport().sendMail({
      from: (config.get("mail") || {}).from || "no-reply@localhost",
      to,
      subject,
      html,
      ...(job.payload && Array.isArray(job.payload.attachments) && job.payload.attachments.length ? { attachments: job.payload.attachments } : {}),
    });
    // bounce/complaint — асинхронні, ловляться вебхуками провайдера (Етап 4)
    return { ok: true, messageId: info.messageId };
  } catch (e) {
    logging.error(e);
    throw e; // черга зробить retry
  }
}

module.exports = { send };
