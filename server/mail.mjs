import nodemailer from 'nodemailer';

export const teamEmail = 'team@autopixelai.com';
export const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export const escapeMailHtml = (value) => value.replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

export function createMailSender(env) {
  const user = env.GOOGLE_SMTP_USER;
  const pass = env.GOOGLE_SMTP_APP_PASSWORD?.replace(/\s/g, '');
  if (!user || !emailPattern.test(user) || !pass) return;
  const transport = nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  return (mail) => transport.sendMail(mail);
}
