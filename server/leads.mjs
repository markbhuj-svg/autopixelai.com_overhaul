import { createHash } from 'node:crypto';
import { companyTypes } from '../src/lead-options.mjs';
import { createMailSender, emailPattern, escapeMailHtml, teamEmail as recipient } from './mail.mjs';

const unavailable = 'We couldn’t confirm your enquiry. Please try again or email team@autopixelai.com.';
const invalid = 'Please check the required fields and complete the security check.';
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const limits = {
  firstName: 80, lastName: 80, email: 160, company: 160, companyType: 80, phone: 40,
  message: 2000, sourcePage: 200, requestType: 80, leadId: 36, turnstileToken: 2048, contactWebsite: 200,
};

function validate(body) {
  if (!body || Array.isArray(body) || body.consent !== true) return;
  const fields = {};
  for (const [key, limit] of Object.entries(limits)) {
    const value = body[key] ?? '';
    if (typeof value !== 'string' || value.length > limit || (key !== 'message' && /[\x00-\x1f\x7f]/.test(value))) return;
    fields[key] = value.trim();
  }
  if (!fields.firstName || !fields.company || !emailPattern.test(fields.email) || fields.contactWebsite ||
      (fields.companyType && !companyTypes.includes(fields.companyType)) ||
      !uuidPattern.test(fields.leadId) || !fields.turnstileToken || !/^\/[a-z0-9/_-]*$/i.test(fields.sourcePage)) return;
  return fields;
}

function isSameOrigin(origin, host) {
  if (!origin) return true;
  try { return new URL(origin).host === host; }
  catch { return false; }
}

function holidayGiftNotification(lead, name, receivedAt) {
  const christmasGifts = lead.requestType === 'christmas-gifts';
  const title = christmasGifts ? 'New Christmas Gifts acceptance' : 'New Year End Holiday Gift request';
  const offer = christmasGifts
    ? 'The dealership accepted a custom signature showroom, account setup with supported integrations, and one month of vehicle image services.'
    : 'Two months free on a monthly AutoPixelAI package, with website and listing integration included.';
  const followUp = christmasGifts
    ? 'Reply to this email to personalize the showroom, check supported integrations, and arrange the start of the image services month.'
    : 'Reply to this email to follow up with the requester and help them book a meeting.';
  const fields = [
    ['Name', name],
    ['Email', lead.email],
    ['Dealership', lead.company],
    ['Received (UTC)', new Date(receivedAt).toISOString()],
    ['Reference', lead.leadId],
    ['Company type', lead.companyType],
    ['Phone', lead.phone],
    ['Notes', lead.message],
  ].filter(([, value]) => value);
  const details = fields.map(([label, value]) =>
    `<dt style="margin-top:12px;color:#f3d28f;font-size:13px">${label}</dt><dd style="margin:0;overflow-wrap:anywhere;white-space:pre-wrap">${escapeMailHtml(value)}</dd>`
  ).join('');
  return {
    subject: `${title} · ${lead.company}`,
    text: [title, offer, fields.map(([label, value]) => `${label}: ${value}`).join('\n'), followUp].join('\n\n'),
    html: `<div style="max-width:520px;margin:0 auto;padding:24px;border:1px solid #766649;border-radius:12px;background:#142119;color:#f5f0e8;font:16px/1.45 Arial,sans-serif">
      <p style="margin:0;color:#f3d28f;font-weight:bold">AutoPixelAI</p>
      <h1 style="margin:12px 0;font-size:25px;line-height:1.2">${title}</h1>
      <p style="margin:0">${offer}</p>
      <dl style="margin:18px 0">${details}</dl>
      <p style="margin:0;padding-top:16px;border-top:1px solid #766649">${followUp}</p>
    </div>`,
  };
}

export function createLeadRoutes({ env = process.env, verify = fetch, deliver } = {}) {
  const user = env.GOOGLE_SMTP_USER;
  const password = env.GOOGLE_SMTP_APP_PASSWORD?.replace(/\s/g, '');
  const enabled = Boolean(user && emailPattern.test(user) && password && env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY);
  if (enabled) deliver ??= createMailSender(env);

  // shortcut: request limits and receipts are per process; move them to shared storage before scaling beyond one instance.
  const receipts = new Map();
  let attemptWindow = 0;
  let attempts = 0;

  function config(_req, res) {
    res.json({ enabled, turnstileSiteKey: enabled ? env.TURNSTILE_SITE_KEY : '' });
  }

  async function submit(req, res) {
    if (!isSameOrigin(req.get('origin'), req.get('host'))) return res.status(403).json({ message: 'Please submit from this website.' });
    if (!enabled) return res.status(503).json({ message: unavailable });
    if (!req.is('application/json')) return res.status(415).json({ message: 'Please submit through the website form.' });
    const fields = validate(req.body);
    if (!fields) return res.status(400).json({ message: invalid });
    const { turnstileToken, contactWebsite, ...lead } = fields;
    const now = Date.now();
    const digest = createHash('sha256').update(JSON.stringify(lead)).digest('hex');
    for (const [id, receipt] of receipts) {
      if (now - receipt.created > 3600000) receipts.delete(id);
    }
    const existing = receipts.get(lead.leadId);
    if (existing && existing.digest !== digest) {
      return res.status(409).json({ message: 'The enquiry changed. Please reload the form and try again.' });
    }
    if (now - attemptWindow >= 600000) {
      attemptWindow = now;
      attempts = 0;
    }
    if (!existing && ++attempts > 30) {
      return res.set('Retry-After', String(Math.ceil((attemptWindow + 600000 - now) / 1000)))
        .status(429).json({ message: 'Please try again shortly or email team@autopixelai.com.' });
    }

    const result = existing?.result ?? sendLead(lead, turnstileToken, req.hostname, now);
    if (!existing) receipts.set(lead.leadId, { digest, created: now, result });
    const { status, body } = await result;
    if (status !== 202 && receipts.get(lead.leadId)?.result === result) receipts.delete(lead.leadId);
    return res.status(status).json(body);
  }

  async function sendLead(lead, token, hostname, receivedAt) {
    try {
      const verified = await verify('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, idempotency_key: lead.leadId }),
        signal: AbortSignal.timeout(10000),
      });
      const verdict = await verified.json();
      if (!verified.ok || verdict.success !== true || verdict.hostname !== hostname || verdict.action !== 'lead') {
        return { status: 400, body: { message: 'Please complete the security check again.' } };
      }

      const name = [lead.firstName, lead.lastName].filter(Boolean).join(' ');
      const notification = /^\/(?:holiday-gift|blackfriday)\/?$/i.test(lead.sourcePage)
        ? holidayGiftNotification(lead, name, receivedAt)
        : {
          subject: `Demo enquiry: ${lead.company}`,
          text: [
            `Reference: ${lead.leadId}`, `Name: ${name}`,
            `Email: ${lead.email}`, `Dealership or company: ${lead.company}`, `Company type: ${lead.companyType || 'Not provided'}`,
            `Phone: ${lead.phone || 'Not provided'}`, `Page: ${lead.sourcePage}`, `Topic: ${lead.requestType}`, '', lead.message,
          ].join('\n'),
        };
      const mail = await deliver({
        from: { name: 'AutoPixelAI Website', address: user },
        to: recipient, replyTo: { address: lead.email },
        messageId: `<${lead.leadId}@autopixelai.com>`,
        ...notification,
      });
      if (!mail.accepted?.some((address) => address.toLowerCase() === recipient)) throw Error('Delivery was not accepted');
      return { status: 202, body: { reference: lead.leadId } };
    } catch {
      return { status: 503, body: { message: unavailable } };
    }
  }

  return { config, submit };
}
