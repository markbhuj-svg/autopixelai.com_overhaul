import { createHmac, randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { createMailSender, emailPattern, teamEmail } from './mail.mjs';

export const qaWindow = 24 * 60 * 60 * 1000;
const retention = 7 * qaWindow;
const verificationRetention = 30 * qaWindow;
const verificationWait = 15000;
const verificationUrl = 'https://api.emailawesome.com/api/validations/email_validation';
const minute = 60000;
const maxResultBytes = 30_000_000;
const imageTypes = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const website = 'https://www.autopixelai.com';
const logo = '/media/autopixelai-logo.webp';
const demoMeeting = 'https://calendar.app.google/KwmUdifNVVWEiDET6';
const demoHeading = 'Curious how this would work for your dealership?';
const demoInvitation = 'In a free demo, our founder can walk you through the photo workflow and answer questions about your inventory.';

async function verificationRequest(fetchImpl, key, url, signal, address) {
  const headers = { 'x-api-key': key, Accept: 'application/json' };
  let response;
  try {
    response = await fetchImpl(url, {
      headers, signal, redirect: 'error',
      ...(address && {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: address }),
      }),
    });
  } catch {
    return { verdict: 'unavailable' };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { verdict: response.status >= 500 ? 'unavailable' : 'blocked' };
  }
  try { return { data: await response.json() }; }
  catch { return { verdict: 'blocked' }; }
}

function mailboxVerdict(validation, emailKey, keyFor) {
  if (['PENDING_BILLING', 'PENDING', 'IN_PROGRESS'].includes(validation?.status)) return 'pending';
  if (validation?.status !== 'COMPLETE' || typeof validation.email_address !== 'string' ||
      keyFor(validation.email_address) !== emailKey) return 'blocked';
  if (validation.email_address_status === 'INVALID') return 'invalid';
  return validation.email_address_status === 'VALID' ? 'deliverable' : 'unverified';
}

async function findMailboxChecks(fetchImpl, key, checks, keyFor, signal) {
  const results = new Map();
  const byProviderId = new Map(checks.filter((check) => check.provider_id).map((check) => [check.provider_id, check]));
  const byEmail = new Map(checks.filter((check) => !check.provider_id).map((check) => [check.email_key, check]));
  const pageSize = 10;
  for (let page = 1; results.size < checks.length; page++) {
    const response = await verificationRequest(fetchImpl, key, verificationUrl + '?page_size=' + pageSize + '&page_number=' + page, signal);
    if (response.verdict) return { results, verdict: response.verdict };
    const { results: rows, total } = response.data ?? {};
    if (!Array.isArray(rows)) return { results, verdict: 'blocked' };
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !row.id) continue;
      const exact = byProviderId.get(row.id);
      const byAddress = byEmail.size && typeof row.email_address === 'string' && byEmail.get(keyFor(row.email_address));
      const check = exact || (byAddress && Date.parse(row.creation_date) >= byAddress.submitted_at - 1000 && byAddress);
      if (check && !results.has(check.id)) results.set(check.id, row);
    }
    if (!rows.length || !(total > page * pageSize)) break;
  }
  return { results };
}

async function canReceiveMail(domain) {
  const dns = new Resolver({ timeout: 750, tries: 1 });
  try {
    const mx = await dns.resolveMx(domain);
    return mx.some(({ exchange }) => exchange && exchange !== '.');
  } catch (error) {
    if (error.code === 'ENOTFOUND') return false;
    if (error.code !== 'ENODATA') return true;
  }
  const addresses = await Promise.allSettled([dns.resolve4(domain), dns.resolve6(domain)]);
  return addresses.some((result) => result.status === 'fulfilled' ||
    !['ENODATA', 'ENOTFOUND'].includes(result.reason?.code));
}

const escape = (value) => value.replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

export function demoMessage({ subject, paragraphs, action, url, branding, attachments }) {
  const text = [
    subject, ...paragraphs, ...(url ? [action + ': ' + url] : []),
    ...(branding ? [
      'Thanks,\nThe AutoPixelAI team\n' + teamEmail,
      demoHeading + '\n' + demoInvitation,
      'Mark Bhuj\nFounder | AutoPixel AI\nMark@AutoPixelAI.com\n437-237-3275\n' + website,
      'Book a free demo with Mark: ' + demoMeeting,
    ] : ['AutoPixelAI']),
  ].join('\n\n');
  const photoCell = ({ label, cid }) => '<td width="50%" valign="top" style="padding:0 4px;color:#f4efe6;font-size:14px">' +
    '<strong>' + label + '</strong><img src="cid:' + cid + '" alt="' + label +
    ' vehicle photo" style="display:block;width:100%;height:auto;margin-top:6px;border-radius:6px"></td>';
  const html = [
    '<div style="background:#0c0b0b;color:#f4efe6;padding:24px;font:16px/1.55 Arial,sans-serif">',
    '<div style="max-width:520px;margin:auto;background:#191717;padding:28px;border:1px solid #48372c;border-radius:14px">',
    branding ? '<a href="' + website + '"><img src="cid:' + branding.logo + '" alt="AutoPixel AI" width="152" height="51" style="display:block;border:0;color:#f7a66f"></a>' :
      '<strong style="color:#f7a66f">AutoPixelAI</strong>',
    '<h1 style="margin:16px 0;font-size:27px;line-height:1.15">' + escape(subject) + '</h1>',
    ...paragraphs.map((line) => '<p>' + escape(line) + '</p>'),
    branding ? '<table role="presentation" width="100%" style="margin-top:20px;border-collapse:collapse"><tr>' +
      branding.photos.map(photoCell).join('') + '</tr></table>' : '',
    url ? '<p style="margin:24px 0 4px"><a style="display:inline-block;background:#f7a66f;color:#17110e;text-decoration:none;font-weight:bold;padding:12px 18px;border-radius:5px" href="' +
      escape(url) + '">' + escape(action) + '</a></p>' : '',
    branding ? '<p style="margin:24px 0 0">Thanks,<br><strong>The AutoPixelAI team</strong><br><a style="color:#f7a66f" href="mailto:' +
      teamEmail + '">' + teamEmail + '</a></p>' +
      '<div style="margin-top:24px;padding:18px 20px;border:1px solid #594030;border-radius:10px;background:#231b17;color:#f4efe6">' +
      '<h2 style="margin:0;font-size:18px;line-height:1.35">' + escape(demoHeading) + '</h2>' +
      '<p style="margin:8px 0 14px;font-size:15px;color:#e5d4c7">' + escape(demoInvitation) + '</p>' +
      '<p style="margin:0;font-size:14px"><strong>Mark Bhuj</strong> <span style="color:#e5d4c7">· Founder, AutoPixel AI</span><br>' +
      '<a style="color:#e5d4c7" href="mailto:Mark@AutoPixelAI.com">Mark@AutoPixelAI.com</a> <span style="color:#e5d4c7">·</span> ' +
      '<a style="color:#e5d4c7" href="tel:+14372373275">437-237-3275</a><br>' +
      '<a style="color:#e5d4c7" href="' + website + '">www.AutoPixelAI.com</a></p>' +
      '<p style="margin:16px 0 0"><a style="display:inline-block;border:1px solid #b77b53;border-radius:5px;padding:8px 12px;color:#f7a66f;text-decoration:none;font-size:14px;font-weight:bold" href="' +
      demoMeeting + '">Book a free demo with Mark</a></p></div>' : '',
    '</div></div>',
  ].join('');
  return { subject, text, html, ...(attachments && { attachments }) };
}

function resultPage(status, path, res) {
  const ready = status === 200;
  const title = ready ? 'Your showroom photo is ready' :
    status === 410 ? 'This photo link has expired' : 'Your photo is temporarily unavailable';
  const content = ready ?
    '<img class="photo" src="' + path + '?image=1" alt="Your finished showroom photo"><a class="button" href="' + path + '?download=1" download>Download results</a>' :
    '<p>' + (status === 410 ? 'Request a new showroom photo or contact us for help.' : 'Try opening this link again in a moment. If it still won’t load, reply to your email and we’ll help.') + '</p>';
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  }).end(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} | AutoPixelAI</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0c0b0b; color: #f4efe6; font: 1rem/1.5 system-ui, sans-serif; }
  main { max-width: 54rem; padding: clamp(1rem, 4vw, 3rem); margin: auto; }
  .logo, .photo { display: block; max-width: 100%; height: auto; }
  h1 { font-size: clamp(1.75rem, 5vw, 2.75rem); line-height: 1.1; }
  .photo { border-radius: 0.75rem; }
  a { color: #f7a66f; }
  .button { display: inline-block; margin-top: 1.25rem; padding: 0.75rem 1.25rem; border-radius: 0.35rem;
    background: #f7a66f; color: #17110e; text-decoration: none; font-weight: 700; }
  a:focus-visible { outline: 2px solid #f4efe6; outline-offset: 4px; }
</style>
<main>
  <a href="${website}"><img class="logo" src="${logo}" alt="AutoPixel AI home" width="152" height="51"></a>
  <h1>${title}</h1>
  ${content}
  <p>Need a hand? <a href="mailto:${teamEmail}">${teamEmail}</a></p>
</main>
</html>`);
}

export function createDemoDelivery({
  env, now, timer, clearTimer, seal, unseal, fetchImpl,
  deliver = createMailSender(env), checkDomain = canReceiveMail,
}) {
  if (!env.DEMO_DB_PATH || !deliver) return;
  const site = new URL(env.DEMO_PUBLIC_ORIGIN || 'https://www.autopixelai.com').origin;
  const database = new DatabaseSync(env.DEMO_DB_PATH);
  database.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=2000;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS demo_jobs (
      id TEXT PRIMARY KEY, purge_at INTEGER NOT NULL, record TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS demo_uploads (
      id TEXT PRIMARY KEY, photo BLOB NOT NULL,
      FOREIGN KEY (id) REFERENCES demo_jobs(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS demo_results (
      id TEXT PRIMARY KEY, photo BLOB NOT NULL, format TEXT NOT NULL,
      FOREIGN KEY (id) REFERENCES demo_jobs(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS demo_verified_emails (
      email_key TEXT PRIMARY KEY, verified_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS demo_mailbox_checks (
      id TEXT PRIMARY KEY, provider_id TEXT, email_key TEXT NOT NULL, submitted_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, verdict TEXT NOT NULL
    )
  `);
  const read = database.prepare('SELECT record FROM demo_jobs WHERE id = ? AND purge_at > ?');
  const list = database.prepare('SELECT record FROM demo_jobs WHERE purge_at > ?');
  const write = database.prepare(`INSERT INTO demo_jobs VALUES (?, ?, ?) ON CONFLICT(id)
    DO UPDATE SET record = excluded.record`);
  const sweep = database.prepare('DELETE FROM demo_jobs WHERE purge_at <= ?');
  const writeUpload = database.prepare('INSERT INTO demo_uploads VALUES (?, ?)');
  const readUpload = database.prepare('SELECT photo FROM demo_uploads WHERE id = ?');
  const deleteUpload = database.prepare('DELETE FROM demo_uploads WHERE id = ?');
  const readResult = database.prepare('SELECT photo, format FROM demo_results WHERE id = ?');
  const writeResult = database.prepare('INSERT OR IGNORE INTO demo_results VALUES (?, ?, ?)');
  const recentAddress = database.prepare(`SELECT COUNT(*) AS count FROM demo_jobs
    WHERE lower(json_extract(record, '$.email.address')) = ?
      AND json_extract(record, '$.email.savedAt') > ?`);
  const readVerification = database.prepare('SELECT verified_at FROM demo_verified_emails WHERE email_key = ? AND verified_at > ?');
  const saveVerification = database.prepare(`INSERT INTO demo_verified_emails VALUES (?, ?) ON CONFLICT(email_key)
    DO UPDATE SET verified_at = MAX(verified_at, excluded.verified_at)`);
  const sweepVerifications = database.prepare('DELETE FROM demo_verified_emails WHERE verified_at <= ?');
  const readMailboxCheck = database.prepare('SELECT verdict FROM demo_mailbox_checks WHERE id = ? AND expires_at > ?');
  const pendingMailboxCheck = database.prepare(`SELECT id FROM demo_mailbox_checks
    WHERE email_key = ? AND expires_at > ? AND verdict = 'pending' ORDER BY expires_at DESC LIMIT 1`);
  const mailboxChecks = database.prepare(`SELECT id, provider_id, email_key, submitted_at FROM demo_mailbox_checks
    WHERE expires_at > ? AND verdict = 'pending'`);
  const insertMailboxCheck = database.prepare('INSERT OR IGNORE INTO demo_mailbox_checks VALUES (?, ?, ?, ?, ?, ?)');
  const updateMailboxCheck = database.prepare("UPDATE demo_mailbox_checks SET provider_id = ?, verdict = ? WHERE id = ? AND verdict = 'pending'");
  const retainMailboxCheck = database.prepare('UPDATE demo_mailbox_checks SET expires_at = ? WHERE id = ?');
  const sweepMailboxChecks = database.prepare('DELETE FROM demo_mailbox_checks WHERE expires_at <= ?');
  const previousVerification = database.prepare(`SELECT MAX(COALESCE(
      json_extract(record, '$.email.verifiedAt'), json_extract(record, '$.email.savedAt')
    )) AS verified_at FROM demo_jobs
    WHERE purge_at > ? AND lower(json_extract(record, '$.email.address')) = ?
      AND json_extract(record, '$.email.verdict') = 'deliverable'`);
  const get = (id) => {
    const row = read.get(id, now());
    return row && JSON.parse(row.record);
  };
  const records = () => list.all(now()).map(({ record }) => JSON.parse(record));
  const save = (record) => write.run(record.id, record.acceptedAt + retention, JSON.stringify(record));
  function storeUpload(record, photo) {
    database.exec('BEGIN');
    try {
      save(record);
      if (photo) writeUpload.run(record.id, photo);
      else deleteUpload.run(record.id);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }
  const emailChecks = [];
  const pendingEmailChecks = new Map();
  const keyFor = (address) => createHmac('sha256', env.DEMO_JOB_SECRET).update(address.toLowerCase()).digest('hex');
  let mailboxOutages = 0;
  let flushing = false;
  let closed = false;
  let tick;

  async function checkMailbox(address, emailKey) {
    const submittedAt = now();
    const deadline = new AbortController();
    const timeout = timer(() => deadline.abort(), verificationWait);
    const signal = deadline.signal;
    try {
      const response = await verificationRequest(fetchImpl, env.EMAILAWESOME_API_KEY, verificationUrl, signal, address);
      if (closed) return { verdict: 'blocked' };
      if (signal.aborted && response.verdict) {
        // A slow POST may have created a check even though its receipt never arrived.
        const verificationId = randomUUID();
        insertMailboxCheck.run(verificationId, null, emailKey, submittedAt, now() + retention + minute, 'pending');
        return { verdict: 'pending', verificationId };
      }
      if (response.verdict) return { verdict: response.verdict };
      let verdict = mailboxVerdict(response.data, emailKey, keyFor);
      const id = response.data?.id;
      if (verdict === 'pending' && (typeof id !== 'string' || !id)) return { verdict: 'blocked' };
      for (let poll = 0; verdict === 'pending'; poll++) {
        try { await delay(poll < 4 ? 500 : 2000, undefined, { signal }); }
        catch { break; }
        const result = await findMailboxChecks(fetchImpl, env.EMAILAWESOME_API_KEY, [{ id, provider_id: id }], keyFor, signal);
        if (result.verdict === 'blocked' || signal.aborted) break;
        const validation = result.results.get(id);
        if (validation) verdict = mailboxVerdict(validation, emailKey, keyFor);
      }
      if (closed) return { verdict: 'blocked' };
      if (verdict === 'pending') {
        insertMailboxCheck.run(id, id, emailKey, submittedAt, now() + retention + minute, verdict);
        return { verdict, verificationId: id };
      }
      if (verdict === 'deliverable') {
        const verifiedAt = now();
        saveVerification.run(emailKey, verifiedAt);
        return { verdict, verifiedAt };
      }
      return { verdict };
    } finally {
      clearTimer(timeout);
    }
  }

  async function refreshMailboxChecks() {
    const checks = mailboxChecks.all(now());
    if (!checks.length || !env.EMAILAWESOME_API_KEY) {
      mailboxOutages = 0;
      return;
    }
    const { results, verdict } = await findMailboxChecks(fetchImpl, env.EMAILAWESOME_API_KEY,
      checks, keyFor, AbortSignal.timeout(8000));
    if (closed) return;
    mailboxOutages = verdict === 'unavailable' ? mailboxOutages + 1 : 0;
    for (const check of checks) {
      const validation = results.get(check.id);
      const resolved = validation ? mailboxVerdict(validation, check.email_key, keyFor) :
        mailboxOutages >= 3 ? 'unavailable' : 'pending';
      if (resolved === 'pending' && (!validation || check.provider_id)) continue;
      if (resolved === 'deliverable') saveVerification.run(check.email_key, now());
      updateMailboxCheck.run(validation?.id ?? check.provider_id, resolved, check.id);
    }
  }

  function deliveryVerdict(email) {
    if (!email) return 'unverified';
    if (email.verificationId) return readMailboxCheck.get(email.verificationId, now())?.verdict;
    if (email.verdict === 'unknown' && readVerification.get(keyFor(email.address), now() - verificationRetention)) return 'deliverable';
    return email.verdict;
  }

  async function getResult(record) {
    const saved = readResult.get(record.id);
    if (saved) return saved;
    const response = await fetchImpl(record.imageUrl, { redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxResultBytes) {
      await response.body?.cancel();
      throw new Error('Image unavailable');
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxResultBytes) throw new Error('Image is too large');
      chunks.push(chunk);
    }
    const photo = Buffer.concat(chunks, size);
    const { format } = await sharp(photo).metadata();
    if (!Object.hasOwn(imageTypes, format)) throw new Error('Unsupported result image');
    if (!closed) writeResult.run(record.id, photo, format);
    return { photo, format };
  }

  async function readyMessage(record, url) {
    const result = await getResult(record);
    if (closed) throw new Error('Delivery closed');
    const original = readUpload.get(record.id)?.photo;
    const cid = (name) => name + '-' + record.id + '@autopixelai.com';
    const preview = (photo) => sharp(photo).rotate().resize({ width: 720, height: 540, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#191717' }).jpeg({ quality: 82 }).toBuffer();
    const [brand, before, after] = await Promise.all([
      sharp(fileURLToPath(new URL('../public' + logo, import.meta.url))).resize(304).png().toBuffer(),
      original && preview(original),
      preview(result.photo),
    ]);
    return {
      subject: 'Your AutoPixelAI showroom photo is ready',
      paragraphs: [
        'Thanks for trying AutoPixelAI. We’ve reviewed your vehicle photo and prepared a showroom-ready version.',
        before ? 'See the original and finished photos below. Use the download link to save your finished photo at full resolution.' :
          'See your finished photo below. Use the download link to save it at full resolution.',
      ],
      action: 'Download results', url,
      branding: {
        logo: cid('logo'),
        photos: [...(before ? [{ label: 'Before', cid: cid('before') }] : []), { label: 'After', cid: cid('after') }],
      },
      attachments: [
        { filename: 'autopixelai-logo.png', content: brand, cid: cid('logo') },
        ...(before ? [{ filename: 'before.jpg', content: before, cid: cid('before') }] : []),
        { filename: 'after.jpg', content: after, cid: cid('after') },
      ],
    };
  }

  async function send(to, id, mail) {
    const result = await deliver({
      from: { name: 'AutoPixelAI', address: env.GOOGLE_SMTP_USER },
      to,
      replyTo: teamEmail,
      messageId: '<' + id + '@autopixelai.com>',
      ...demoMessage(mail),
    });
    if (!result.accepted?.some((address) => address.toLowerCase() === to.toLowerCase())) {
      throw new Error('SMTP did not accept the recipient');
    }
  }

  async function flush() {
    if (flushing || closed) return;
    flushing = true;
    try {
      sweep.run(now());
      sweepVerifications.run(now() - verificationRetention);
      sweepMailboxChecks.run(now());
      await refreshMailboxChecks();
      if (closed) return;
      for (const record of records()) {
        if (closed) break;
        const ready = record.state === 'ready';
        if (!ready && record.state !== 'failed') continue;
        const verdict = deliveryVerdict(record.email);
        if (verdict !== 'deliverable' && verdict !== 'unavailable') continue;
        const targets = ready ? ['visitor', 'team'] : ['visitor'];
        for (const target of targets) {
          if (closed) break;
          const fresh = get(record.id);
          if (!fresh) break;
          const previous = fresh.mail?.[target];
          if (previous?.sent || previous?.attempts >= 5 || previous?.next > now()) continue;
          const url = ready ? site + '/api/demo/result/' + seal({ purpose: 'result', id: record.id }) : '';
          const attempts = (previous?.attempts || 0) + 1;
          const outcome = { attempts, next: now() + Math.min(30, 2 ** attempts) * minute };
          (fresh.mail ??= {})[target] = outcome;
          save(fresh);
          try {
            if (target === 'team') {
              await send(teamEmail, record.id + '-team', {
                subject: 'Try It showroom photo ready',
                paragraphs: [
                  'A visitor finished a showroom photo on ' + record.source + '.',
                  'AutoBG batch: ' + record.batchID,
                  'Submitted email: ' + (fresh.email?.address || 'None'),
                  'Mailbox check: ' + (verdict === 'deliverable' ? 'Deliverable' : 'Verification service unavailable'),
                ],
                action: 'View showroom photo', url,
              });
            } else {
              const mail = ready ? await readyMessage(record, url) : {
                subject: 'We couldn’t finish your AutoPixelAI photo',
                paragraphs: ['Please try another vehicle photo or reply to this email for help.'],
                action: 'Try another photo', url: site + '/try-it/',
              };
              if (closed) break;
              await send(record.email.address, record.id + '-visitor', mail);
            }
            outcome.sent = true;
          } catch {
            if (attempts === 5) console.warn('Try It email delivery needs attention', record.batchID, target);
          }
          if (!closed) {
            const latest = get(record.id);
            if (latest) {
              latest.mail[target] = outcome;
              if (target === 'visitor' && outcome.sent) storeUpload(latest);
              else save(latest);
            }
          }
        }
      }
    } finally {
      flushing = false;
    }
  }
  function runWorker() {
    void flush().catch(() => console.warn('Try It email delivery worker could not run'));
    tick = timer(runWorker, 15000);
  }
  const wake = () => void flush().catch(() => console.warn('Try It email delivery worker could not run'));
  runWorker();

  async function validateEmail(value) {
    const address = typeof value === 'string' ? value.trim() : '';
    const [local, domain] = address.split('@');
    if (address.length > 254 || local.length > 64 || !emailPattern.test(address)) {
      return { status: 400, message: 'Enter a valid email address.' };
    }
    const normalized = address.toLowerCase();
    if (recentAddress.get(normalized, now() - 60 * minute).count >= 3) {
      return { status: 429, message: 'Please wait a moment and try again.' };
    }
    try {
      const emailKey = keyFor(normalized);
      const cutoff = now() - verificationRetention;
      const cached = readVerification.get(emailKey, cutoff);
      const verifiedAt = cached?.verified_at ?? previousVerification.get(now(), normalized).verified_at;
      if (verifiedAt > cutoff) {
        if (!cached) saveVerification.run(emailKey, verifiedAt);
        return { email: { address, verdict: 'deliverable', verifiedAt, savedAt: now() } };
      }
      if (!(await checkDomain(domain.toLowerCase()))) {
        return { status: 400, message: 'This email domain can’t receive mail. Check the spelling and try again.' };
      }
      if (closed) return { status: 503, message: 'Email is temporarily unavailable. Please try again.' };
      if (!env.EMAILAWESOME_API_KEY) return { status: 503 };
      const saved = pendingMailboxCheck.get(emailKey, now());
      if (saved) {
        retainMailboxCheck.run(now() + retention + minute, saved.id);
        return { email: { address, verdict: 'pending', verificationId: saved.id, savedAt: now() } };
      }
      let pending = pendingEmailChecks.get(emailKey);
      if (!pending) {
        while (emailChecks.length && emailChecks[0] <= now() - minute) emailChecks.shift();
        if (emailChecks.length >= 10) return { status: 429, message: 'Please wait a moment and try again.' };
        emailChecks.push(now());
        pending = checkMailbox(address, emailKey).finally(() => pendingEmailChecks.delete(emailKey));
        pendingEmailChecks.set(emailKey, pending);
      }
      const verification = await pending;
      if (verification.verdict === 'invalid') {
        return { status: 400, message: 'This address can’t receive email. Check the spelling or use another address.' };
      }
      if (verification.verdict === 'unverified') {
        return { status: 400, message: 'We couldn’t verify this mailbox. Try another email address.' };
      }
      if (verification.verdict === 'blocked') return { status: 503 };
      if (closed) return { status: 503, message: 'Email is temporarily unavailable. Please try again.' };
      return { email: { address, ...verification, savedAt: now() } };
    } catch {
      return { status: 503, message: 'We couldn’t check your email. Please try again.' };
    }
  }

  async function link(res, token, query) {
    const data = unseal(token);
    const record = data?.purpose === 'result' && get(data.id);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noimageindex');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const download = query.get('download') === '1';
    const image = download || query.get('image') === '1';
    const path = '/api/demo/result/' + token;
    if (record?.state !== 'ready') {
      if (!image) return resultPage(410, path, res);
      return res.writeHead(410).end();
    }
    try {
      const result = await getResult(record);
      if (!image) return resultPage(200, path, res);
      const extension = result.format === 'jpeg' ? 'jpg' : result.format;
      res.setHeader('Content-Type', imageTypes[result.format]);
      res.setHeader('Content-Disposition', (download ? 'attachment' : 'inline') + '; filename="autopixelai-showroom-photo.' + extension + '"');
      res.setHeader('Content-Length', result.photo.length);
      res.end(result.photo);
    } catch {
      if (!image) return resultPage(502, path, res);
      res.writeHead(502).end();
    }
  }

  return {
    get,
    records,
    save,
    storeUpload,
    uploadPhoto: (id) => readUpload.get(id)?.photo,
    deliveryVerdict,
    validateEmail,
    link,
    finish(job) {
      const record = get(job.id);
      if (!record || record.state === 'ready' || record.state === 'failed') return;
      const finished = { ...record, state: job.state, message: job.message, imageUrl: job.imageUrl, finishedAt: now() };
      if (job.state === 'ready') save(finished);
      else storeUpload(finished);
      wake();
    },
    close() {
      closed = true;
      clearTimer(tick);
      database.close();
    },
  };
}
