import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { createDemoDelivery, emailAwesomeCallbackPath, qaWindow } from './demo-delivery.mjs';

const api = 'https://apis.autobg.ai/public/api/v1/';
const maxImage = 15_000_000,
  life = 3600000,
  wait = 120000,
  uploadRetry = 60000;
const formats = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const unavailable = 'Please try again in a moment.';
const fault = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

function readBody(req, maxBytes = maxImage + 65536) {
  return new Promise((resolve, reject) => {
    let size = 0,
      finished = false;
    const chunks = [];
    const fail = (error) => {
      if (!finished) {
        finished = true;
        chunks.length = 0;
        reject(error);
      }
    };
    req.on('data', (chunk) => {
      if (finished) return;
      size += chunk.length;
      if (size > maxBytes) fail(fault(413, 'The submission is too large.'));
      else chunks.push(chunk);
    });
    req.once('end', () => {
      if (!finished) {
        finished = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.once('error', () => fail(fault(400, 'The upload was interrupted.')));
    req.once('aborted', () => fail(fault(400, 'The upload was interrupted.')));
  });
}

async function parseImage(req) {
  const type = req.headers['content-type'] || '';
  if (!type.toLowerCase().startsWith('multipart/form-data;'))
    throw fault(415, 'Please upload a JPG, PNG or WebP photo.');
  if (Number(req.headers['content-length']) > maxImage + 65536)
    throw fault(413, 'Choose one photo no larger than 15 MB.');
  const bytes = await readBody(req);
  let form;
  try {
    form = await new Response(bytes, { headers: { 'content-type': type } }).formData();
  } catch {
    throw fault(400, 'The upload could not be read. Choose the photo again.');
  }
  const image = form.get('image'),
    id = form.get('submissionId'),
    email = form.get('email');
  if (
    form.getAll('image').length !== 1 ||
    form.getAll('submissionId').length !== 1 ||
    form.getAll('email').length > 1 ||
    typeof id !== 'string' ||
    !idPattern.test(id) ||
    !image ||
    typeof image === 'string' ||
    [...form].some(([name, value]) => name !== 'image' && typeof value !== 'string')
  )
    throw fault(400, 'Please choose one photo at a time.');
  if (image.size > maxImage) throw fault(413, 'Choose one photo no larger than 15 MB.');
  if (!image.size) throw fault(422, 'This photo is empty. Choose another image.');
  if (!Object.values(formats).includes(image.type)) throw fault(415, 'Choose a JPG, PNG or WebP photo.');
  const data = Buffer.from(await image.arrayBuffer());
  let format;
  try {
    const decoder = sharp(data, { limitInputPixels: 25_000_000, failOn: 'warning' }),
      metadata = await decoder.metadata();
    format = metadata.format;
    if (!formats[format] || formats[format] !== image.type || (metadata.pages || 1) > 1)
      throw new Error('Unsupported format');
    await decoder.resize(1, 1).raw().toBuffer();
  } catch {
    throw fault(
      422,
      'This image could not be read. Choose a valid JPG, PNG or WebP photo up to 25 megapixels.',
    );
  }
  return {
    id: id.toLowerCase(),
    email: typeof email === 'string' ? email.trim() : '',
    source: form.get('source') === '/' ? '/' : '/try-it/',
    data,
    type: formats[format],
    extension: format === 'jpeg' ? 'jpg' : format,
    digest: createHash('sha256').update(data).update(image.type).digest('hex'),
  };
}

export function createDemoHandler({
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  deliver,
  checkDomain,
} = {}) {
  const key = env.Autobg_API_KEY || '',
    secret = env.DEMO_JOB_SECRET || '';
  const enabled = Boolean(key && !/[\r\n]/.test(key) && secret.length >= 32);
  const encryptionKey = createHash('sha256').update(secret).digest();
  // shortcut: submission deduplication is process-local; use durable shared state before multi-instance scaling.
  const submissions = new Map(),
    jobs = new Map(),
    queue = [],
    calls = [];
  const shutdown = new AbortController();
  let closed = false,
    busy = false,
    pumpTimer = null,
    blockedUntil = 0,
    uploadBlockedUntil = 0,
    uploadTimer,
    submitting = false,
    showroomTemplate;
  const timer = (fn, ms) => {
    const handle = setTimer(fn, Math.min(2147483647, Math.max(0, ms)));
    handle?.unref?.();
    return handle;
  };
  const delivery = enabled ? createDemoDelivery({
    env, now, timer, clearTimer, seal, unseal, fetchImpl, deliver, checkDomain,
  }) : undefined;
  const reply = (res, status, body) => {
    if (!res.destroyed)
      res
        .writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-robots-tag': 'noindex',
          'x-content-type-options': 'nosniff',
        })
        .end(JSON.stringify(body));
  };
  function seal(payload) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  }
  function unseal(receipt) {
    try {
      if (!/^[a-z0-9_-]{40,1024}$/i.test(receipt)) throw new Error();
      const packed = Buffer.from(receipt, 'base64url');
      if (packed.toString('base64url') !== receipt) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', encryptionKey, packed.subarray(0, 12));
      decipher.setAuthTag(packed.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString());
    } catch { return undefined; }
  }
  function finish(job) {
    clearTimer(job.timer);
    clearTimer(job.deadlineTimer);
    jobs.delete(job.id);
    delivery.finish(job);
  }
  function expire(job) {
    job.state = 'failed';
    job.message = 'We couldn’t finish this photo in time. Please try another photo or contact our team.';
    finish(job);
  }
  async function provider(path, body, upload = false) {
    let response;
    try {
      response = await fetchImpl(api + path, {
        method: 'POST',
        headers: { Authorization: key, ...(!upload && body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: upload ? body : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(upload ? 60000 : 10000)]),
      });
    } catch (error) {
      const connectionNotMade = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']
        .includes(error.cause?.code);
      throw fault(503, unavailable, { transient: true, rejected: connectionNotMade });
    }
    if (response.status === 429) {
      const raw = response.headers.get('retry-after'),
        seconds = Number(raw),
        date = Date.parse(raw || '');
      const delay =
        raw && Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(date) ? date - now() : 10000;
      throw fault(503, 'Processing is busy. We’ll check this photo again.', {
        transient: true,
        rejected: true,
        retryAfter: Math.max(1000, delay),
      });
    }
    if (!response.ok) {
      const rejected = response.status >= 400 && response.status < 500 && ![408, 409].includes(response.status);
      throw fault(503, unavailable, { transient: !upload, rejected });
    }
    let text = '';
    try {
      for await (const chunk of response.body) {
        text += Buffer.from(chunk).toString('utf8');
        if (text.length > 262144) throw new Error();
      }
    } catch {
      throw fault(503, unavailable, { transient: true });
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw fault(503, unavailable, { transient: true });
    }
    if (path === 'images/downloadImages-v2' && payload?.status === false &&
      /^qa\/qc under process\.?$/i.test(payload.message?.trim?.() || '')) return null;
    if (!payload || payload.status !== true) {
      throw fault(503, unavailable, { transient: !upload, rejected: payload?.status === false });
    }
    return payload;
  }
  function getShowroomTemplate() {
    showroomTemplate ??= provider('templates/list').then(({ data }) => {
      if (Array.isArray(data)) {
        for (const name of ['390', 'bf2']) {
          const matches = data.filter((template) => typeof template?.templateName === 'string' &&
            template.templateName.trim().toLowerCase() === name);
          if (matches.length === 1 && Number.isSafeInteger(matches[0].templateID) && matches[0].templateID > 0) {
            return String(matches[0].templateID);
          }
        }
      }
      throw new Error('The selected showroom template was not found');
    }).catch((error) => {
      showroomTemplate = undefined;
      throw error;
    });
    return showroomTemplate;
  }
  function resultUrl(value, batchID) {
    try {
      const url = new URL(value);
      if (
        url.protocol !== 'https:' ||
        url.hostname !== 's3.ap-south-1.amazonaws.com' ||
        url.port ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !new RegExp(`^/autobgv1\\.1/processed/\\d+/${batchID}/[a-z0-9._-]+\\.(?:jpe?g|png|webp)$`, 'i').test(
          url.pathname,
        )
      )
        throw new Error();
      return url.href;
    } catch {
      throw fault(503, 'The finished image could not be verified. Please contact our team.');
    }
  }
  async function retrieve(job) {
    const payload = await provider('images/downloadImages-v2', { batchID: job.batchID });
    if (!payload) return { state: 'processing' };
    if (
      !Array.isArray(payload.data) ||
      payload.data.length !== 1 ||
      !payload.data[0] ||
      typeof payload.data[0] !== 'object'
    )
      throw fault(503, unavailable, { transient: true });
    const image = payload.data[0];
    if (image.isFailed === true)
      return {
        state: 'failed',
        message: 'This photo could not be processed. Please try another valid vehicle photo.',
      };
    if (image.isProcessed === true && image.isFailed === false)
      return { state: 'ready', imageUrl: resultUrl(image.s3Url, job.batchID) };
    if (image.isProcessed === false && image.isFailed === false)
      return { state: 'processing' };
    throw fault(503, unavailable, { transient: true });
  }
  async function pump() {
    if (busy || closed || pumpTimer !== null) return;
    busy = true;
    try {
      while (queue.length && !closed) {
        while (calls.length && calls[0] <= now() - 60000) calls.shift();
        const delay = Math.max(blockedUntil - now(), calls.length >= 90 ? calls[0] + 60001 - now() : 0);
        if (delay > 0) {
          pumpTimer = timer(() => {
            pumpTimer = null;
            void pump();
          }, delay);
          break;
        }
        const { job, resolve } = queue.shift();
        if (job.state !== 'processing') {
          resolve();
          continue;
        }
        calls.push(now());
        try {
          const result = await retrieve(job);
          if (!closed && job.state === 'processing') {
            Object.assign(job, result);
            job.failures = 0;
          }
        } catch (error) {
          if (error.retryAfter) blockedUntil = Math.max(blockedUntil, now() + error.retryAfter);
          job.failures++;
          if (!closed && job.state === 'processing' && !error.transient) {
            job.state = 'failed';
            job.message = error.message || unavailable;
          }
        }
        if (!closed && job.state !== 'processing' && jobs.has(job.id)) finish(job);
        resolve();
      }
    } finally {
      busy = false;
    }
  }
  async function poll(job) {
    if (closed || job.state !== 'processing') return;
    if (now() >= job.deadline) {
      expire(job);
      return;
    }
    await new Promise((resolve) => {
      queue.push({ job, resolve });
      void pump();
    });
    if (!closed && job.state === 'processing') {
      const elapsed = now() - job.acceptedAt;
      const delay = elapsed >= wait ? 60000 : job.failures
        ? Math.min(20000, 5000 * 2 ** Math.min(job.failures - 1, 2))
        : now() - job.acceptedAt < 30000
          ? 3000
          : 5000;
      job.timer = timer(
        () => {
          job.timer = null;
          return poll(job);
        },
        Math.min(delay, Math.max(0, job.deadline - now())),
      );
    }
  }
  function makeJob({ id, batchID, acceptedAt, processingAt = acceptedAt }) {
    const job = { id, batchID, acceptedAt: processingAt, deadline: processingAt + qaWindow, state: 'processing', failures: 0 };
    jobs.set(id, job);
    job.deadlineTimer = timer(() => expire(job), job.deadline - now());
    job.timer = timer(() => poll(job), 0);
  }

  async function submitQueuedPhotos() {
    if (!delivery || closed || submitting || now() < uploadBlockedUntil) return;
    submitting = true;
    try {
      for (const record of delivery.records()) {
        if (closed || now() < uploadBlockedUntil) break;
        if (record.state !== 'queued' || record.nextAttemptAt > now()) continue;
        if (now() >= record.acceptedAt + qaWindow) {
          delivery.finish({ id: record.id, state: 'failed' });
          continue;
        }
        let templateID;
        try {
          templateID = await getShowroomTemplate();
        } catch {
          if (!closed) uploadBlockedUntil = now() + uploadRetry;
          break;
        }
        if (closed) break;
        if (['invalid', 'unverified', 'blocked'].includes(delivery.deliveryVerdict(record.email))) {
          delivery.finish({ id: record.id, state: 'failed' });
          continue;
        }
        const photo = delivery.uploadPhoto(record.id);
        if (!photo) {
          delivery.finish({ id: record.id, state: 'failed' });
          continue;
        }
        const form = new FormData();
        form.set('cc', new Blob([photo], { type: record.type }), record.id + '.' + record.extension);
        form.set('numberPlate', record.email.address);
        form.set('templateCC', templateID);
        form.set('processType', 'collab');
        delivery.save({ ...record, state: 'submitting' });
        try {
          const payload = await provider('images/uploadWithTemplateCC', form, true);
          if (closed) break;
          const batchID = String(payload.data?.batchID ?? '');
          if (!/^\d{1,30}$/.test(batchID)) throw new Error('Missing batch ID');
          const accepted = { ...record, batchID, processingAt: now(), state: 'processing' };
          delivery.save(accepted);
          makeJob(accepted);
        } catch (error) {
          if (closed) break;
          if (error.rejected) {
            const delay = Math.max(uploadRetry, error.retryAfter ?? 0);
            delivery.save({ ...record, state: 'queued', nextAttemptAt: now() + delay });
            uploadBlockedUntil = now() + delay;
          } else {
            // A timeout can leave an accepted batch remote-side. Keep the photo for manual recovery.
            delivery.save({ ...record, state: 'awaiting-review' });
            console.warn('Check uncertain AutoBG upload before replaying', record.id);
          }
        }
      }
    } finally {
      submitting = false;
    }
  }
  function wakeUploads() {
    void submitQueuedPhotos().catch(() => console.warn('Could not run Try It upload queue'));
  }
  function runUploads() {
    wakeUploads();
    uploadTimer = timer(runUploads, 15000);
  }
  for (const saved of delivery?.records() ?? []) {
    if (saved.state === 'processing') makeJob(saved);
    if (saved.state === 'submitting') {
      delivery.save({ ...saved, state: 'awaiting-review' });
      console.warn('Check interrupted AutoBG upload before replaying', saved.id);
    }
  }
  if (delivery) runUploads();
  function requireSameOrigin(req) {
    let origin;
    try { origin = new URL(req.headers.origin).host; } catch {}
    if (!origin || origin !== req.headers.host) throw fault(403, 'Please submit from this website.');
  }
  const handler = async (req, res) => {
    try {
      for (const [id, entry] of submissions) if (entry.expiresAt <= now()) submissions.delete(id);
      const { pathname: path, searchParams } = new URL(req.url, 'http://localhost');
      if (path === '/api/demo/config' && req.method === 'GET') {
        reply(res, 200, { enabled: Boolean(delivery) });
        return;
      }
      if (!enabled || closed) {
        reply(res, 503, { message: unavailable });
        return;
      }
      if (path === emailAwesomeCallbackPath && req.method === 'POST') {
        if (!delivery) throw fault(503, unavailable);
        const id = searchParams.get('check');
        if (!idPattern.test(id || '') || !delivery.authorizeMailboxCallback(id, req.headers.authorization))
          throw fault(401, 'Unauthorized callback.');
        const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
        if (type !== 'application/json') throw fault(415, 'Expected a JSON callback.');
        const bytes = await readBody(req, 8192);
        let payload;
        try { payload = JSON.parse(bytes); }
        catch { throw fault(400, 'Invalid callback.'); }
        if (!delivery.receiveMailboxCallback(id, payload)) throw fault(400, 'Invalid callback.');
        res.writeHead(204).end();
        return;
      }
      const link = path.match(/^\/api\/demo\/result\/([a-z0-9_-]{40,1024})$/i);
      if (delivery && link && (req.method === 'GET' || req.method === 'HEAD')) {
        await delivery.link(res, link[1], searchParams);
        return;
      }
      if (path === '/api/demo/jobs' && req.method === 'POST') {
        if (!delivery) throw fault(503, unavailable);
        requireSameOrigin(req);
        const image = await parseImage(req),
          existing = submissions.get(image.id);
        if (existing) {
          if (existing.digest !== image.digest || existing.email !== image.email)
            throw fault(409, 'This upload reference belongs to a different photo or email.');
          const result = await existing.promise;
          reply(res, result.status, result.body);
          return;
        }
        const saved = delivery.get(image.id);
        if (saved) {
          if (saved.digest !== image.digest || saved.email?.address !== image.email)
            throw fault(409, 'This upload reference belongs to a different photo or email.');
          if (saved.expiresAt <= now()) throw fault(410, 'This upload reference has expired.');
          reply(res, 202, { accepted: true, ...(saved.email.verdict === 'pending' && { verificationPending: true }) });
          return;
        }
        const send = async () => {
          const { email, status, message } = await delivery.validateEmail(image.email);
          if (!email) {
            return {
              status,
              retryable: true,
              body: status === 400 ? { message, field: 'email' } : { message: unavailable },
            };
          }
          const acceptedAt = now();
          delivery.storeUpload({
            id: image.id,
            acceptedAt,
            expiresAt: acceptedAt + life,
            state: 'queued',
            email,
            source: image.source,
            digest: image.digest,
            type: image.type,
            extension: image.extension,
          }, image.data);
          wakeUploads();
          return { status: 202, body: { accepted: true, ...(email.verdict === 'pending' && { verificationPending: true }) } };
        };
        const promise = send();
        submissions.set(image.id, { digest: image.digest, email: image.email, promise, expiresAt: now() + life });
        const result = await promise;
        if (result.retryable) submissions.delete(image.id);
        reply(res, result.status, result.body);
        return;
      }
      reply(res, req.method === 'GET' ? 404 : 405, { message: 'This demo request is not supported.' });
    } catch (error) {
      const status = error.status || 503;
      reply(res, status, { message: status < 500 ? error.message : unavailable });
    }
  };
  handler.close = () => {
    if (closed) return;
    closed = true;
    shutdown.abort();
    clearTimer(pumpTimer);
    clearTimer(uploadTimer);
    for (const job of jobs.values()) {
      clearTimer(job.timer);
      clearTimer(job.deadlineTimer);
    }
    for (const entry of queue) entry.resolve();
    queue.length = 0;
    delivery?.close();
  };
  return handler;
}
