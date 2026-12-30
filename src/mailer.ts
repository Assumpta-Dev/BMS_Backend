import nodemailer from 'nodemailer';

// Sends only when SMTP is configured; never blocks or breaks the request.
export async function sendMail(to: string, subject: string, text: string) {
  if (!process.env.SMTP_HOST) return;
  try {
    const t = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    await t.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text });
  } catch (e) {
    console.error('Email failed:', e);
  }
}
