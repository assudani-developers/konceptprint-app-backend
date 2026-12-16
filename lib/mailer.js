import nodemailer from 'nodemailer';
import { getSettings } from './db.js';
import { runWithResilience } from './infra/redisClient.js';

export function getSmtpConfig() {
  const s = getSettings() || {};
  const host = String(process.env.SMTP_HOST || s.smtpHost || '').trim();
  const port = Number(process.env.SMTP_PORT || s.smtpPort || 587);
  const user = String(process.env.SMTP_USER || s.smtpUser || '').trim();
  let pass = String(process.env.SMTP_PASS || s.smtpPass || '').trim();
  if (/gmail/i.test(host) || /^[a-z]{4}\s+[a-z]{4}\s+[a-z]{4}\s+[a-z]{4}$/i.test(pass)) {
    pass = pass.replace(/\s+/g, '');
  }
  const from = String(process.env.SMTP_FROM || s.smtpFrom || user || s.email || 'no-reply@konceptprint.in').trim();
  const safePort = Number.isFinite(port) && port > 0 ? port : 587;
  const secure = process.env.SMTP_SECURE === 'true' || safePort === 465;
  return { host, port: safePort, user, pass, from, secure, configured: Boolean(host && user && pass) };
}

function buildTransport(cfg, portOverride = null) {
  const port = portOverride || cfg.port;
  return nodemailer.createTransport({
    host: cfg.host,
    port,
    secure: port === 465,
    requireTLS: port === 587,
    family: 4,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 12000,
    tls: { minVersion: 'TLSv1.2' },
    auth: { user: cfg.user, pass: cfg.pass },
  });
}

export async function sendEmail({ to, subject, text, html }) {
  const cfg = getSmtpConfig();
  if (!cfg.configured) {
    if (process.env.NODE_ENV !== 'test') {
      console.log(`[mail:dev-fallback] To: ${to} | Subject: ${subject}\n${text || ''}`);
    }
    return { delivered: false, simulated: true, reason: 'SMTP not configured' };
  }
  try {
    try {
      await runWithResilience(
        'smtp',
        () => buildTransport(cfg).sendMail({ from: cfg.from, to, subject, text, html }),
        { maxAttempts: 3, baseDelayMs: 400, failureThreshold: 5, resetMs: 60e3 }
      );
    } catch (primaryErr) {
      if (cfg.port === 465 && /gmail|smtp/i.test(cfg.host) && !primaryErr.circuitOpen) {
        await buildTransport(cfg, 587).sendMail({ from: cfg.from, to, subject, text, html });
      } else {
        throw primaryErr;
      }
    }
    return { delivered: true, simulated: false };
  } catch (err) {
    console.error('[mail:error]', err.message);
    return { delivered: false, simulated: false, error: err.message };
  }
}

export async function send2faCodeEmail({ to, name, code }) {
  const safeName = String(name || 'there').replace(/[<>&]/g, '');
  return sendEmail({
    to,
    subject: `${code} is your FlowKase verification code`,
    text: `Hi ${safeName},\n\nYour FlowKase login verification code is: ${code}\nIt expires in 10 minutes.\n\nIf you did not try to sign in, please ignore this email and change your password.`,
    html: `<div style="font-family:sans-serif;max-width:460px;padding:24px;border:1px solid #eadfe3;border-radius:14px">
      <h2 style="margin:0 0 8px;color:#6B1D2F">FlowKase Verification</h2>
      <p style="color:#4a3f43;margin:0 0 18px">Hi ${safeName}, use this 6-digit code to finish logging in:</p>
      <div style="font-size:30px;font-weight:800;letter-spacing:6px;background:#faf8f8;padding:14px 18px;border-radius:10px;text-align:center;color:#171214">${code}</div>
      <p style="color:#75686d;font-size:12.5px;margin:16px 0 0">Valid for 10 minutes. Do not share this code with anyone.</p>
    </div>`,
  });
}
