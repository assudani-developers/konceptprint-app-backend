import nodemailer from 'nodemailer';
import { getSettings } from './db.js';

export function getSmtpConfig() {
  const s = getSettings();
  const host = process.env.SMTP_HOST || s.smtpHost || '';
  const port = Number(process.env.SMTP_PORT || s.smtpPort || 587);
  const user = process.env.SMTP_USER || s.smtpUser || '';
  const pass = process.env.SMTP_PASS || s.smtpPass || '';
  const from = process.env.SMTP_FROM || s.smtpFrom || user || s.email || 'no-reply@konceptprint.in';
  const secure = process.env.SMTP_SECURE === 'true' || port === 465;
  return { host, port, user, pass, from, secure, configured: Boolean(host && user && pass) };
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
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: { user: cfg.user, pass: cfg.pass },
      connectionTimeout: 6000,
      greetingTimeout: 6000,
    });
    await transporter.sendMail({ from: cfg.from, to, subject, text, html });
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
    subject: `${code} is your Koncept Print verification code`,
    text: `Hi ${safeName},\n\nYour Koncept Print login verification code is: ${code}\nIt expires in 10 minutes.\n\nIf you did not try to sign in, please ignore this email and change your password.`,
    html: `<div style="font-family:sans-serif;max-width:460px;padding:24px;border:1px solid #eadfe3;border-radius:14px">
      <h2 style="margin:0 0 8px;color:#6B1D2F">Koncept Print Verification</h2>
      <p style="color:#4a3f43;margin:0 0 18px">Hi ${safeName}, use this 6-digit code to finish logging in:</p>
      <div style="font-size:30px;font-weight:800;letter-spacing:6px;background:#faf8f8;padding:14px 18px;border-radius:10px;text-align:center;color:#171214">${code}</div>
      <p style="color:#75686d;font-size:12.5px;margin:16px 0 0">Valid for 10 minutes. Do not share this code with anyone.</p>
    </div>`,
  });
}
