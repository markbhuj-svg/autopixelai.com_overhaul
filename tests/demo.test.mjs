import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomUUID } from 'node:crypto';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { createDemoHandler } from '../server/demo.mjs';

const env = {
  Autobg_API_KEY: 'private-test-key',
  DEMO_JOB_SECRET: 'private-test-receipt-secret-32-characters',
  DEMO_DB_PATH: ':memory:',
  GOOGLE_SMTP_USER: 'team@autopixelai.com',
  EMAILAWESOME_API_KEY: 'stub-mailbox-key',
};
const photo = await readFile('public/media/original-front-small.webp');
const imageUrl = 'https://s3.ap-south-1.amazonaws.com/autobgv1.1/processed/100/12345/result.jpg';
const pending = {
  status: true,
  message: '',
  data: [
    {
      picID: null,
      picName: 'photo.webp',
      s3Url: null,
      isProcessed: false,
      isFailed: false,
      picStatus: 'PENDING',
    },
  ],
};
const ready = {
  status: true,
  message: '',
  data: [{ picID: 42, picName: 'photo.webp', s3Url: imageUrl, isProcessed: true, isFailed: false }],
};

function clock() {
  let time = 1700000000000,
    id = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (fn, delay) => {
      const key = ++id;
      timers.set(key, { fn, at: time + delay });
      return key;
    },
    clearTimer: (key) => timers.delete(key),
    async advance(ms) {
      const target = time + ms;
      for (let count = 0; count < 1000; count++) {
        await tick();
        const next = [...timers]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) {
          time = target;
          await tick();
          return;
        }
        time = next[1].at;
        timers.delete(next[0]);
        void next[1].fn();
        await tick();
        await tick();
      }
      throw new Error('Timer loop did not settle');
    },
  };
}
async function fixture(t, options = {}) {
  const timers = clock(),
    calls = [],
    templateRequests = [],
    templates = options.templates ?? [
      { templateID: 390, templateName: 'Other showroom' },
      { templateID: 1111, templateName: 'bF2' },
      { templateID: 8193, templateName: '390' },
    ],
    responses = options.responses || [pending, ready];
  const fixtureEnv = { DEMO_PUBLIC_ORIGIN: 'http://127.0.0.1:4322', ...(options.env ?? env) };
  if (fixtureEnv.DEMO_DB_PATH === ':memory:') {
    fixtureEnv.DEMO_DB_PATH = 'file:autopixel-test-' + randomUUID() + '?mode=memory&cache=shared';
  }
  const handler = createDemoHandler({
    ...timers,
    checkDomain: async () => true,
    deliver: async (mail) => ({ accepted: [mail.to] }),
    ...options,
    env: fixtureEnv,
    fetchImpl: async (url, request) => {
      if (url.endsWith('/templates/list')) {
        templateRequests.push(request);
        return Response.json({ status: true, data: templates });
      }
      if (fixtureEnv.EMAILAWESOME_API_KEY === 'stub-mailbox-key' && url.startsWith('https://api.emailawesome.com/')) {
        return Response.json({ status: 'COMPLETE', email_address: JSON.parse(request.body).email, email_address_status: 'VALID' });
      }
      if (options.fetchImpl) return options.fetchImpl(url, request);
      if (url.startsWith('https://s3.ap-south-1.amazonaws.com/')) {
        return new Response(photo, { headers: { 'content-type': 'application/octet-stream' } });
      }
      calls.push({ url, request });
      if (url.endsWith('/uploadWithTemplateCC'))
        return Response.json({
          status: true,
          message: '',
          data: {
            batchID: String(
              12345 + calls.filter((c) => c.url.endsWith('/uploadWithTemplateCC')).length - 1,
            ),
          },
        });
      assert.ok(url.endsWith('/downloadImages-v2'));
      const response = responses.length > 1 ? responses.shift() : responses[0];
      return response instanceof Response ? response : Response.json(response);
    },
  });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    handler.close();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  function form(id = randomUUID(), bytes = photo, type = 'image/webp') {
    const body = new FormData();
    body.set('submissionId', id);
    body.set('image', new Blob([bytes], { type }), 'photo.webp');
    body.set('email', 'photo-' + id + '@example.org');
    return body;
  }
  let lastId;
  const upload = (body = form(), headers = {}) => {
    lastId = body.get('submissionId');
    return fetch(base + '/api/demo/jobs', { method: 'POST', body, headers: { origin: base, ...headers } });
  };
  const job = (id = lastId) => {
    const db = new DatabaseSync(fixtureEnv.DEMO_DB_PATH, { readOnly: true });
    try {
      const row = db.prepare('SELECT record FROM demo_jobs WHERE id = ?').get(id);
      return row && JSON.parse(row.record);
    } finally { db.close(); }
  };
  return { base, timers, calls, templateRequests, handler, form, upload, job };
}

test('unconfigured demo fails closed without exposing private configuration', async (t) => {
  const f = await fixture(t, { env: {} });
  assert.deepEqual(await (await fetch(f.base + '/api/demo/config')).json(), { enabled: false });
  assert.equal((await f.upload()).status, 503);
  assert.equal(f.calls.length, 0);
});
test('one upload uses collab, the submitted email as batch name and the account ID for template 390', async (t) => {
  const f = await fixture(t),
    form = f.form();
  form.set('templateCC', '999');
  form.set('processType', 'ai');
  form.set('email', 'Photo+sales@gmail.com');
  const response = await f.upload(form);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true });
  const upload = f.calls[0].request;
  assert.equal(upload.headers.Authorization, env.Autobg_API_KEY);
  assert.equal(upload.redirect, 'error');
  assert.equal(upload.body.get('templateCC'), '8193');
  assert.equal(f.templateRequests[0].method, 'POST');
  assert.equal(f.templateRequests[0].headers.Authorization, env.Autobg_API_KEY);
  assert.equal(upload.body.get('processType'), 'collab');
  assert.equal(upload.body.get('numberPlate'), 'Photo+sales@gmail.com');
  assert.match(upload.body.get('cc').name, /^[a-f0-9-]+\.webp$/);
  await f.timers.advance(0);
  assert.equal(f.job().state, 'processing');
  await f.timers.advance(3000);
  assert.equal(f.job().imageUrl, imageUrl);
  const count = f.calls.length;
  await f.timers.advance(30000);
  assert.equal(f.calls.length, count);
});
test('the selected showroom can be retried, falls back to bF2 and looks up successful matches once', async (t) => {
  const templates = [], f = await fixture(t, { templates }), photo = f.form();
  assert.equal((await f.upload(photo)).status, 202);
  assert.equal(f.calls.length, 0);
  assert.equal(f.job().state, 'queued');
  templates.push({ templateName: 'bF2', templateID: 712 });
  await f.timers.advance(60000);
  assert.equal((await f.upload(photo)).status, 202);
  assert.equal((await f.upload()).status, 202);
  assert.equal(f.templateRequests.length, 2);
  const uploads = f.calls.filter(({ url }) => url.endsWith('/uploadWithTemplateCC'));
  assert.equal(uploads.length, 2);
  assert.ok(uploads.every(({ request }) => request.body.get('templateCC') === '712'));
});
test('Gmail delivery survives restart and a long QA wait without a confirmation email', async (t) => {
  const sent = [];
  const mailEnv = {
    ...env,
    GOOGLE_SMTP_USER: 'team@autopixelai.com',
    DEMO_PUBLIC_ORIGIN: 'http://127.0.0.1:4322',
    DEMO_DB_PATH: join(tmpdir(), 'autopixel-demo-test-' + randomUUID() + '.sqlite'),
  };
  const work = {
    env: mailEnv,
    checkDomain: async (domain) => domain === 'gmail.com',
    deliver: async (mail) => {
      sent.push(mail);
      return { accepted: [mail.to] };
    },
  };
  const qaPending = { status: false, message: 'QA/QC under process', data: [] };
  const f = await fixture(t, { ...work, responses: [qaPending] });
  const id = randomUUID();
  const form = f.form(id);
  form.set('source', '/');
  form.set('email', 'visitor@gmail.com');
  const accepted = await (await f.upload(form)).json();
  await f.timers.advance(0);
  assert.equal(f.job().state, 'processing');
  assert.equal((await (await fetch(f.base + '/api/demo/config')).json()).enabled, true);
  assert.equal((await f.upload(form, { origin: 'https://other.example' })).status, 403);
  assert.equal(sent.length, 0);
  f.handler.close();

  let reviewComplete = false;
  let resultFetches = 0;
  const f2 = await fixture(t, {
    ...work,
    fetchImpl: async (url) => {
      if (url === imageUrl) {
        resultFetches++;
        return new Response(photo, { headers: { 'content-type': 'application/octet-stream' } });
      }
      assert.ok(url.endsWith('/downloadImages-v2'), 'The original batch is reused after restart');
      return Response.json(reviewComplete ? ready : qaPending);
    },
  });
  const retry = await (await f2.upload(form)).json();
  assert.deepEqual(retry, accepted);
  await f2.timers.advance(121000);
  assert.equal(f2.job().state, 'processing');
  reviewComplete = true;
  await f2.timers.advance(60000);
  assert.equal(f2.job().state, 'ready');
  for (let i = 0; i < 100 && !f2.job().mail?.team?.sent; i++) await delay(20);
  assert.deepEqual(sent.map((mail) => mail.to), ['visitor@gmail.com', 'team@autopixelai.com']);
  const visitor = sent[0];
  assert.match(visitor.html, /Download results/);
  assert.match(visitor.html, /href="https:\/\/www\.autopixelai\.com"><img src="cid:logo-/);
  assert.match(visitor.html, /href="https:\/\/calendar\.app\.google\/KwmUdifNVVWEiDET6"/);
  assert.match(visitor.text, /The AutoPixelAI team\nteam@autopixelai\.com\n\nCurious how this would work for your dealership\?[\s\S]+\n\nMark Bhuj/);
  assert.match(visitor.html, /<h2[^>]*>Curious how this would work for your dealership\?<\/h2>/);
  assert.deepEqual(visitor.attachments.map(({ filename }) => filename), ['autopixelai-logo.png', 'before.jpg', 'after.jpg']);
  for (const { cid, content } of visitor.attachments) {
    assert.ok(visitor.html.includes('src="cid:' + cid + '"'));
    assert.ok(content.length > 0);
  }
  assert.doesNotMatch(sent[0].text, /\bReference:|TRY20231114/);
  assert.match(sent[1].text, /Submitted email: visitor@gmail\.com/);
  assert.equal(sent[1].subject, 'Try It showroom photo ready');
  assert.ok(sent.every((mail) => mail.from.address === 'team@autopixelai.com'));
  await f2.timers.advance(60000);
  assert.equal(sent.length, 2);
  const resultLink = new URL(sent[0].text.match(/https?:\/\/\S+/)[0]);
  assert.equal(resultLink.origin, mailEnv.DEMO_PUBLIC_ORIGIN);
  const resultPath = resultLink.pathname;
  f2.handler.close();
  const f3 = await fixture(t, { ...work, fetchImpl: async () => { throw new Error('Image host unavailable'); } });
  const result = await fetch(f3.base + resultPath);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.headers.get('x-robots-tag'), 'noindex, nofollow, noimageindex');
  assert.match(result.headers.get('content-type'), /^text\/html/);
  assert.match(await result.text(), /\?download=1" download>Download results/);
  const image = await fetch(f3.base + resultPath + '?image=1');
  assert.equal(image.headers.get('content-type'), 'image/webp');
  assert.equal(image.headers.get('content-disposition'), 'inline; filename="autopixelai-showroom-photo.webp"');
  const download = await fetch(f3.base + resultPath + '?download=1');
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="autopixelai-showroom-photo.webp"');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), photo);
  assert.equal(resultFetches, 1);
  const invalid = await fetch(f3.base + resultPath + 'x');
  assert.equal(invalid.status, 410);
});
test('missing, invalid and inconclusive email checks prevent the AutoBG upload', async (t) => {
  const checks = [];
  let validation;
  let polls;
  const f = await fixture(t, {
    env: { ...env, EMAILAWESOME_API_KEY: 'test-mailbox-key' },
    checkDomain: async (domain) => domain !== 'example.invalid',
    fetchImpl: async (url, request) => {
      if (url.endsWith('/uploadWithTemplateCC')) {
        checks.push('AutoBG');
        return Response.json({ status: true, data: { batchID: '12345' } });
      }
      if (url.endsWith('/downloadImages-v2')) return Response.json(ready);
      const check = new URL(url);
      assert.equal(check.origin, 'https://api.emailawesome.com');
      assert.equal(request.headers['x-api-key'], 'test-mailbox-key');
      if (request.method === 'POST') {
        assert.equal(check.pathname, '/api/validations/email_validation');
        checks.push('EmailAwesome submit');
        polls = 0;
        const { email } = JSON.parse(request.body);
        validation = {
          id: 'validation-' + checks.length,
          status: 'COMPLETE',
          email_address: email,
          email_address_status: email === 'bad@gmail.com' ? 'INVALID' : 'CATCH_ALL',
        };
        return Response.json({ ...validation, status: 'PENDING_BILLING', email_address_status: 'PENDING' }, { status: 201 });
      }
      checks.push('EmailAwesome result');
      assert.equal(check.pathname, '/api/validations/email_validation/' + validation.id);
      const pendingStatus = ['IN-PROGRESS', 'IN_PROGRESS'][polls++];
      const current = pendingStatus ? { ...validation, status: pendingStatus, email_address_status: 'PENDING' } : validation;
      return Response.json(current);
    },
  });
  const form = f.form();
  form.delete('email');
  const missing = await f.upload(form);
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).field, 'email');
  form.set('email', 'nobody@example.invalid');
  assert.equal((await f.upload(form)).status, 400);
  assert.deepEqual(checks, []);
  form.set('email', 'bad@gmail.com');
  const rejected = await f.upload(form);
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { field: 'email', message: 'This address can’t receive email. Check the spelling or use another address.' });
  const verification = ['EmailAwesome submit', 'EmailAwesome result', 'EmailAwesome result', 'EmailAwesome result'];
  assert.deepEqual(checks, verification);
  form.set('email', 'sales@dealership.example');
  const submitted = await f.upload(form);
  assert.equal(submitted.status, 400);
  assert.equal((await submitted.json()).field, 'email');
  assert.deepEqual(checks, [...verification, ...verification]);
});
test('confirmed mailboxes reuse one verification across concurrent submissions and restarts', async (t) => {
  const mailEnv = {
    ...env,
    EMAILAWESOME_API_KEY: 'test-mailbox-key',
    DEMO_DB_PATH: join(tmpdir(), 'autopixel-verification-' + randomUUID() + '.sqlite'),
  };
  let time = Date.parse('2026-12-01T00:00:00Z');
  const checked = [];
  const options = {
    env: mailEnv,
    now: () => time,
    fetchImpl: async (url, request) => {
      if (url.endsWith('/uploadWithTemplateCC')) return Response.json({ status: true, data: { batchID: '12345' } });
      if (url.endsWith('/downloadImages-v2')) return Response.json(pending);
      assert.equal(new URL(url).hostname, 'api.emailawesome.com');
      const { email } = JSON.parse(request.body);
      checked.push(email.toLowerCase());
      await delay(40);
      return Response.json({
        id: 'validation-' + checked.length, status: 'COMPLETE', email_address: email,
        email_address_status: email.startsWith('unknown') ? 'CATCH_ALL' : 'VALID',
      });
    },
  };
  const submit = (f, email) => {
    const form = f.form();
    form.set('email', email);
    return f.upload(form);
  };
  const first = await fixture(t, options);
  const address = 'sales@example.org';
  const [one, two] = await Promise.all([submit(first, address), submit(first, 'Sales@Example.org')]);
  assert.equal(one.status, 202);
  assert.equal(two.status, 202);
  assert.deepEqual(checked, [address]);
  first.handler.close();

  time += 24 * 60 * 60 * 1000;
  const restarted = await fixture(t, options);
  assert.equal((await submit(restarted, address)).status, 202);
  assert.equal(restarted.job().email.verdict, 'deliverable');
  assert.deepEqual(checked, [address]);

  const unknown = 'unknown@example.org';
  assert.equal((await submit(restarted, unknown)).status, 400);
  assert.equal((await submit(restarted, unknown)).status, 400);
  assert.deepEqual(checked, [address, unknown, unknown]);

  time += 29 * 24 * 60 * 60 * 1000;
  assert.equal((await submit(restarted, address)).status, 202);
  assert.deepEqual(checked, [address, unknown, unknown, address]);
});
test('the 15-second handoff starts AutoBG and resumes the same verification after a restart', async (t) => {
  for (const [final, delayedReceipt] of [['VALID', false], ['INVALID', false], ['UNKNOWN', false], ['VALID', true]]) {
    const { promise: submitted, resolve: markSubmitted } = Promise.withResolvers();
    const mailEnv = {
      ...env,
      EMAILAWESOME_API_KEY: 'test-mailbox-key',
      DEMO_DB_PATH: join(tmpdir(), 'autopixel-verification-' + randomUUID() + '.sqlite'),
    };
    let uploads = 0;
    let checks = 0;
    let verdict = 'PENDING';
    let outage = false;
    const sent = [];
    const address = 'slow@example.org';
    const id = randomUUID();
    const validation = () => ({
      id: 'slow-verification', status: verdict === 'PENDING' ? 'IN_PROGRESS' : 'COMPLETE',
      email_address: address, email_address_status: verdict,
      creation_date: new Date(1700000000000).toISOString(),
    });
    const options = {
      env: mailEnv,
      deliver: async (mail) => { sent.push(mail); return { accepted: [mail.to] }; },
      fetchImpl: async (url, request) => {
        if (url === imageUrl) return new Response(photo);
        if (url.endsWith('/uploadWithTemplateCC')) {
          uploads++;
          return Response.json({ status: true, data: { batchID: '12345' } });
        }
        if (url.endsWith('/downloadImages-v2')) return Response.json(ready);
        if (request.method === 'POST') {
          checks++;
          markSubmitted();
          if (delayedReceipt) {
            await delay(60000, undefined, { signal: request.signal });
          }
          return Response.json(validation());
        }
        if (outage) return Response.json({}, { status: 503 });
        if (url.endsWith('/slow-verification')) return Response.json(validation());
        return Response.json({ results: [{
          ...validation(), id: 'older-verification', status: 'COMPLETE', email_address_status: 'INVALID',
          creation_date: new Date(1699990000000).toISOString(),
        }, validation()] });
      },
    };
    const f = await fixture(t, options);
    const form = f.form(id);
    form.set('email', address);
    const request = f.upload(form);
    await submitted;
    await f.timers.advance(14999);
    assert.equal(uploads, 0);
    await f.timers.advance(1);
    assert.deepEqual(await (await request).json(), { accepted: true, verificationPending: true });
    await f.timers.advance(0);
    assert.equal(uploads, 1);
    assert.equal(f.job(id).state, 'ready');
    assert.equal(sent.length, 0);
    f.handler.close();

    outage = true;
    const restarted = await fixture(t, options);
    await restarted.timers.advance(15000);
    assert.equal(sent.length, 0);
    outage = false;
    verdict = final;
    await restarted.timers.advance(15000);
    if (final === 'VALID') {
      for (let i = 0; i < 100 && !restarted.job(id).mail?.team?.sent; i++) await delay(20);
      assert.deepEqual(sent.map((mail) => mail.to), [address, 'team@autopixelai.com']);
      assert.match(sent[1].text, /Mailbox check: Deliverable/);
    } else {
      assert.equal(sent.length, 0);
    }
    assert.equal(checks, 1);
    assert.equal(uploads, 1);
  }
});
test('authenticated EmailAwesome callbacks resolve the correct submission in either payload format', async (t) => {
  for (const wrapped of [false, true]) {
    const receipt = Promise.withResolvers();
    const submitted = Promise.withResolvers();
    const sent = [];
    const lookups = [];
    const f = await fixture(t, {
      env: { ...env, EMAILAWESOME_API_KEY: 'test-mailbox-key', DEMO_PUBLIC_ORIGIN: 'https://www.autopixelai.com' },
      deliver: async (mail) => { sent.push(mail); return { accepted: [mail.to] }; },
      fetchImpl: async (url, request) => {
        if (url === imageUrl) return new Response(photo);
        if (url.endsWith('/uploadWithTemplateCC')) return Response.json({ status: true, data: { batchID: '12345' } });
        if (url.endsWith('/downloadImages-v2')) return Response.json(ready);
        if (request.method === 'POST') {
          submitted.resolve(JSON.parse(request.body));
          return receipt.promise;
        }
        lookups.push(url);
        return new Response(null, { status: 503 });
      },
    });
    const form = f.form();
    const upload = f.upload(form);
    const { email, results_callback: callback } = await submitted.promise;
    const receiptResponse = Response.json({ id: 'callback-validation', status: 'PENDING_BILLING' }, { status: 201 });
    if (wrapped) receipt.resolve(receiptResponse);
    assert.ok(callback);
    const endpoint = new URL(callback.url);
    assert.equal(endpoint.origin, 'https://www.autopixelai.com');
    assert.equal(callback.method, 'POST');
    const validation = {
      id: 'callback-validation', status: 'COMPLETE', email_address: email,
      email_address_status: wrapped ? 'VALID' : 'INVALID',
    };
    const post = (payload, headers = callback.headers) => fetch(f.base + endpoint.pathname + endpoint.search, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(wrapped ? { validation: payload } : payload),
    });
    assert.equal((await post(validation, {})).status, 401);
    assert.equal((await post({ ...validation, email_address: 'unrelated@example.org' })).status, 204);
    if (wrapped) assert.equal((await post({ ...validation, id: 'unrelated-validation' })).status, 204);
    assert.equal((await post(validation)).status, 204);
    assert.equal((await post(validation)).status, 204);
    if (!wrapped) receipt.resolve(receiptResponse);
    const result = await upload;
    assert.equal(result.status, wrapped ? 202 : 400);
    assert.deepEqual(lookups, []);
    await f.timers.advance(0);
    if (wrapped) {
      for (let i = 0; i < 100 && !f.job().mail?.team?.sent; i++) await delay(20);
      assert.deepEqual(sent.map((mail) => mail.to), [email, 'team@autopixelai.com']);
    } else {
      assert.equal(f.job(), undefined);
      assert.equal(sent.length, 0);
    }
  }
});

test('EmailAwesome polls by validation ID after the 429 Retry-After window', async (t) => {
  const submitted = Promise.withResolvers();
  const urls = [];
  let first = true;
  const f = await fixture(t, {
    env: { ...env, EMAILAWESOME_API_KEY: 'test-mailbox-key', DEMO_PUBLIC_ORIGIN: 'http://127.0.0.1:4322' },
    fetchImpl: async (url, request) => {
      if (url.endsWith('/uploadWithTemplateCC')) return Response.json({ status: true, data: { batchID: '12345' } });
      if (url.endsWith('/downloadImages-v2')) return Response.json(pending);
      if (request.method === 'POST') {
        const { email } = JSON.parse(request.body);
        submitted.resolve();
        return Response.json({ id: 'rate-limited-check', status: 'PENDING', email_address: email });
      }
      urls.push(url);
      if (first) {
        first = false;
        return new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
      }
      return Response.json({
        id: 'rate-limited-check', status: 'COMPLETE', email_address: 'slow@example.org', email_address_status: 'VALID',
      });
    },
  });
  const form = f.form();
  form.set('email', 'slow@example.org');
  const upload = f.upload(form);
  await submitted.promise;
  for (let i = 0; i < 100 && !urls.length; i++) await delay(20);
  const lookup = 'https://api.emailawesome.com/api/validations/email_validation/rate-limited-check';
  assert.deepEqual(urls, [lookup]);
  await f.timers.advance(15000);
  assert.deepEqual(await (await upload).json(), { accepted: true, verificationPending: true });
  await f.timers.advance(14999);
  assert.deepEqual(urls, [lookup]);
  await f.timers.advance(1);
  assert.deepEqual(urls, [lookup, lookup]);
});

test('photo delivery falls back when EmailAwesome is down but rejects account errors', async (t) => {
  for (const status of [503, 401, 402]) {
    const sent = [];
    const f = await fixture(t, {
      env: { ...env, EMAILAWESOME_API_KEY: 'test-mailbox-key' },
      deliver: async (mail) => { sent.push(mail); return { accepted: [mail.to] }; },
      fetchImpl: async (url) => {
        if (url === imageUrl) return new Response(photo);
        if (url.endsWith('/uploadWithTemplateCC')) return Response.json({ status: true, data: { batchID: '12345' } });
        if (url.endsWith('/downloadImages-v2')) return Response.json(ready);
        assert.ok(url.startsWith('https://api.emailawesome.com/'));
        return Response.json({ detail: 'private provider diagnostic' }, { status });
      },
    });
    const response = await f.upload();
    if (status === 503) {
      assert.equal(response.status, 202);
      await f.timers.advance(0);
      for (let i = 0; i < 100 && !f.job().mail?.team?.sent; i++) await delay(20);
      assert.equal(sent.length, 2);
      assert.match(sent[1].text, /Verification service unavailable/);
    } else {
      assert.equal(response.status, 503);
      assert.doesNotMatch(await response.text(), /private provider/);
      assert.equal(f.job(), undefined);
      assert.equal(sent.length, 0);
    }
  }
});
test('concurrent identical submissions reuse one upload; changed input conflicts', async (t) => {
  const f = await fixture(t),
    id = randomUUID();
  const responses = await Promise.all([f.upload(f.form(id)), f.upload(f.form(id))]);
  assert.ok(responses.every((r) => r.status === 202));
  const bodies = await Promise.all(responses.map((r) => r.json()));
  assert.deepEqual(bodies, [{ accepted: true }, { accepted: true }]);
  assert.equal(f.calls.filter((c) => c.url.endsWith('/uploadWithTemplateCC')).length, 1);
  const changedAddress = f.form(id);
  changedAddress.set('email', 'different@gmail.com');
  assert.equal((await f.upload(changedAddress)).status, 409);
  const other = await readFile('public/media/original-side-small.webp');
  assert.equal((await f.upload(f.form(id, other))).status, 409);
});
test('unsupported, corrupt, empty, multiple and oversized images never reach provider', async (t) => {
  const f = await fixture(t);
  for (const [bytes, type] of [
    [Buffer.from('<svg/>'), 'image/svg+xml'],
    [Buffer.from('not an image'), 'image/webp'],
    [Buffer.alloc(0), 'image/webp'],
    [photo.subarray(0, 40), 'image/webp'],
    [Buffer.alloc(15_000_001), 'image/webp'],
  ]) {
    assert.ok([413, 415, 422].includes((await f.upload(f.form(randomUUID(), bytes, type))).status));
  }
  const multiple = f.form();
  multiple.append('image', new Blob([photo], { type: 'image/webp' }), 'second.webp');
  assert.equal((await f.upload(multiple)).status, 400);
  assert.equal(f.calls.length, 0);
});
test('missing origin and cross-origin upload are rejected', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.upload(f.form(), { origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(f.base + '/api/demo/jobs', { method: 'POST', body: f.form() })).status, 403);
  assert.equal(f.calls.length, 0);
});
test('the upload response has no result and there are no public status or event routes', async (t) => {
  const f = await fixture(t), id = randomUUID();
  assert.deepEqual(await (await f.upload(f.form(id))).json(), { accepted: true });
  await f.timers.advance(3000);
  assert.equal(f.job(id).state, 'ready');
  const calls = f.calls.length;
  for (const suffix of ['', '/events']) {
    const response = await fetch(f.base + '/api/demo/jobs/' + id + suffix);
    assert.equal(response.status, 404);
    assert.doesNotMatch(await response.text(), /s3\.ap-south-1|imageUrl/);
  }
  assert.equal(f.calls.length, calls);
});
test('per-image failure is terminal even when overall status is true', async (t) => {
  const failed = {
    status: true,
    message: '',
    data: [
      {
        picID: 1,
        picName: 'x.webp',
        s3Url: null,
        isProcessed: false,
        isFailed: true,
        picStatus: 'FAILED',
        errorMessage: 'private-test-key internal error',
      },
    ],
  };
  const f = await fixture(t, { responses: [failed] });
  await f.upload();
  await f.timers.advance(0);
  const result = f.job();
  assert.equal(result.state, 'failed');
  assert.doesNotMatch(result.message, /private-test-key|internal error/);
  const count = f.calls.length;
  await f.timers.advance(30000);
  assert.equal(f.calls.length, count);
});
test('unsafe result URLs never become deliverable results', async (t) => {
  for (const url of [
    'https://evil.example/result.jpg',
    'http://s3.ap-south-1.amazonaws.com/x',
    'https://s3.ap-south-1.amazonaws.com/autobgv1.1/original/x.jpg',
    'https://user:pass@s3.ap-south-1.amazonaws.com/autobgv1.1/processed/x.jpg',
  ]) {
    const f = await fixture(t, { responses: [{ ...ready, data: [{ ...ready.data[0], s3Url: url }] }] });
    await f.upload();
    await f.timers.advance(0);
    const result = f.job();
    assert.equal(result.state, 'failed');
    assert.equal(result.imageUrl, undefined);
  }
});
test('after two minutes, background QA polls the same batch less often', async (t) => {
  const f = await fixture(t, { responses: [pending] });
  await f.upload();
  await f.timers.advance(125000);
  const count = f.calls.length;
  await f.timers.advance(10000);
  assert.equal(f.calls.length, count);
  assert.equal(f.job().state, 'processing');
  assert.equal(f.calls.filter((c) => c.url.endsWith('/uploadWithTemplateCC')).length, 1);
});
test('provider-level result failures leave the accepted batch pending until a result arrives', async (t) => {
  const f = await fixture(t, {
      responses: [{ status: false, message: 'Authentication Error: Batch Not Found', data: [] }, ready],
    });
  await f.upload();
  await f.timers.advance(0);
  const result = f.job();
  assert.equal(result.state, 'processing');
  assert.equal(result.imageUrl, undefined);
  await f.timers.advance(5000);
  assert.equal(f.job().state, 'ready');
});
test('an uncertain upload timeout is not automatically re-uploaded on replay', async (t) => {
  let uploads = 0;
  const f = await fixture(t, {
      fetchImpl: async () => {
        uploads++;
        throw new Error('private-test-key timeout');
      },
    }),
    id = randomUUID();
  for (let i = 0; i < 2; i++) {
    const result = await f.upload(f.form(id));
    assert.equal(result.status, 202);
    assert.deepEqual(await result.json(), { accepted: true });
  }
  await f.timers.advance(120000);
  assert.equal(uploads, 1);
  assert.equal(f.job().state, 'awaiting-review');
});
test('provider balance and authorization failures leave photos in the server queue', async (t) => {
  for (const reply of [
    { status: 200, body: { status: false, message: 'Insufficient balance for account private-test-key' } },
    { status: 402, body: { message: 'Credit balance exhausted' } },
    { status: 401, body: { message: 'Bad provider key' } },
  ]) {
    const f = await fixture(t, { fetchImpl: async () => Response.json(reply.body, { status: reply.status }) });
    const result = await f.upload();
    assert.equal(result.status, 202);
    assert.deepEqual(await result.json(), { accepted: true });
    assert.equal(f.job().state, 'queued');
  }
});
test('queued photo survives restart and reaches AutoBG after a provider rejection', async (t) => {
  const sharedEnv = { ...env, DEMO_DB_PATH: join(tmpdir(), 'autopixel-queued-photo-' + randomUUID() + '.sqlite') };
  const f = await fixture(t, {
    env: sharedEnv,
    fetchImpl: async () => Response.json({ status: false, message: 'Insufficient provider credits' }),
  });
  const id = randomUUID();
  assert.deepEqual(await (await f.upload(f.form(id))).json(), { accepted: true });
  assert.equal(f.job(id).state, 'queued');
  f.handler.close();
  const restarted = await fixture(t, { env: sharedEnv, responses: [ready] });
  await restarted.timers.advance(59999);
  assert.equal(restarted.calls.length, 0);
  await restarted.timers.advance(1);
  const [{ request }] = restarted.calls;
  assert.equal(request.body.get('numberPlate'), 'photo-' + id + '@example.org');
  assert.deepEqual(Buffer.from(await request.body.get('cc').arrayBuffer()), photo);
  assert.equal(restarted.job(id).state, 'ready');
});
test('background poll intervals back off after thirty seconds', async (t) => {
  const f = await fixture(t, { responses: [pending] });
  await f.upload();
  await f.timers.advance(0);
  let count = f.calls.length;
  await f.timers.advance(2999);
  assert.equal(f.calls.length, count);
  await f.timers.advance(1);
  assert.equal(f.calls.length, count + 1);
  await f.timers.advance(27000);
  count = f.calls.length;
  await f.timers.advance(4999);
  assert.equal(f.calls.length, count);
  await f.timers.advance(1);
  assert.equal(f.calls.length, count + 1);
});
test('429 respects Retry-After before retrieving an accepted result', async (t) => {
  const f = await fixture(t, {
      responses: [new Response('{}', { status: 429, headers: { 'retry-after': '10' } }), ready],
    });
  await f.upload();
  await f.timers.advance(0);
  const count = f.calls.length;
  await f.timers.advance(9999);
  assert.equal(f.calls.length, count);
  await f.timers.advance(1);
  assert.equal(f.job().state, 'ready');
});
test('a long provider cooldown is respected even after the automatic waiting deadline', async (t) => {
  const f = await fixture(t, {
    responses: [new Response('{}', { status: 429, headers: { 'retry-after': '180' } }), pending],
  });
  await f.upload();
  await f.timers.advance(0);
  await f.timers.advance(120001);
  await f.upload();
  await f.timers.advance(0);
  const results = () => f.calls.filter((c) => c.url.endsWith('/downloadImages-v2')).length;
  assert.equal(results(), 1);
  await f.timers.advance(59998);
  assert.equal(results(), 1);
  await f.timers.advance(1);
  assert.ok(results() > 1);
});
test('queued job resumes after restart without another image upload', async (t) => {
  const disk = { ...env, DEMO_DB_PATH: join(tmpdir(), 'autopixel-demo-restart-' + randomUUID() + '.sqlite') };
  const first = await fixture(t, { env: disk, responses: [pending] }), id = randomUUID();
  await first.upload(first.form(id));
  first.handler.close();
  const second = await fixture(t, { env: disk, responses: [ready] });
  assert.equal(second.job(id).state, 'processing');
  await second.timers.advance(0);
  assert.equal(second.job(id).state, 'ready');
  assert.ok(second.calls.every((c) => c.url.endsWith('/downloadImages-v2')));
});
test('shared result scheduler stays under ninety requests in a rolling minute', async (t) => {
  const disk = { ...env, DEMO_DB_PATH: join(tmpdir(), 'autopixel-scheduler-' + randomUUID() + '.sqlite') };
  const f = await fixture(t, { env: disk, responses: [pending] });
  const forms = Array.from({ length: 91 }, () => f.form());
  const db = new DatabaseSync(disk.DEMO_DB_PATH);
  try {
    const cache = db.prepare('INSERT INTO demo_verified_emails VALUES (?, ?)');
    for (const form of forms) {
      const key = createHmac('sha256', env.DEMO_JOB_SECRET).update(form.get('email')).digest('hex');
      cache.run(key, f.timers.now());
    }
  } finally {
    db.close();
  }
  const uploads = await Promise.all(forms.map((form) => f.upload(form)));
  assert.ok(uploads.every((response) => response.status === 202));
  await f.timers.advance(0);
  const results = () => f.calls.filter((c) => c.url.endsWith('/downloadImages-v2')).length;
  assert.equal(results(), 90);
  await f.timers.advance(59999);
  assert.equal(results(), 90);
  await f.timers.advance(2);
  assert.ok(results() > 90);
});
