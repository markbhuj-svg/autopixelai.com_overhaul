import express from 'express';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import publicShowroomImages from '../src/data/public-showroom-images.json' with { type: 'json' };
import { createDemoHandler } from './demo.mjs';
import { createLeadRoutes } from './leads.mjs';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
await stat(new URL('../dist/index.html', import.meta.url));
const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (process.env.NOINDEX === 'true') res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});
app.use((req, res, next) => {
  let path;
  try { path = decodeURIComponent(req.path).replace(/\/+/g, '/').toLowerCase(); }
  catch { return res.sendStatus(400); }
  if (/^\/(?:blackfriday|holiday-gift)(?:\/index\.html)?\/?$/.test(path) &&
      req.path !== '/holiday-gift/' && ['GET', 'HEAD'].includes(req.method)) {
    return res.redirect(301, '/holiday-gift/' + req.url.slice(req.path.length));
  }
  if (/^\/(?:seeall|viewall)(?:\.html)?(?:\/|$)/.test(path) ||
      /^\/(?:inventory|vlp)(?:\/|$)/.test(path) ||
      /^\/assets\/client-comparison\//.test(path) ||
      (path.startsWith('/assets/client-showrooms/') &&
        !Object.hasOwn(publicShowroomImages, path.replace(/-thumb\.webp$/, '.webp')))) {
    res.set('X-Robots-Tag', 'noindex, nofollow, noimageindex');
  }
  const gallery = /^\/(seeall|viewall)(?:\.html)?\/?$/.exec(path);
  if (gallery && ['GET', 'HEAD'].includes(req.method)) {
    const canonical = gallery[1] === 'seeall' ? '/SeeAll' : '/ViewAll';
    if (req.path !== canonical) return res.redirect(301, canonical + req.url.slice(req.path.length));
    return res.sendFile(canonical.slice(1) + '/index.html', { root: dist });
  }
  const inventory = /^\/(?:inventory|vlp)(?:\/([a-z0-9-]+))?\/?$/.exec(path);
  if (inventory && ['GET', 'HEAD'].includes(req.method)) {
    const canonical = inventory[1] ? `/vlp/${inventory[1]}/` : '/vlp';
    if (req.path !== canonical) return res.redirect(301, canonical + req.url.slice(req.path.length));
    if (!inventory[1]) return res.sendFile('vlp/index.html', { root: dist });
  }
  next();
});

const leads = createLeadRoutes();
const demo = createDemoHandler();
app.use('/api', (_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
  next();
});
app.get('/api/lead-config', leads.config);
app.post('/api/leads', express.json({ limit: '12kb' }), leads.submit);
app.use((req, res, next) => {
  if (req.path.startsWith('/api/demo/')) return demo(req, res);
  next();
});
app.get('/healthz', (_req, res) => res.set('Cache-Control', 'no-store').json({ status: 'ok' }));
app.get('/photo-app.html', (req, res) => res.redirect(301, '/photo-app/' + req.url.slice(req.path.length)));
app.use('/_astro', express.static(fileURLToPath(new URL('../dist/_astro/', import.meta.url)), {
  maxAge: '1y', immutable: true, index: false, redirect: false,
}));
app.use(express.static(dist, { maxAge: '1h' }));
app.use((_req, res) => res.status(404).type('text/plain').send('Page not found.'));
app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status === 413 ? 413 : error.status === 400 ? 400 : 500;
  return res.status(status).json({
    message: status === 413 ? 'Please shorten your enquiry.' : status === 400 ? 'Please check the form and try again.' : 'The request could not be completed.',
  });
});

const server = app.listen(Number(process.env.PORT ?? 4173), process.env.HOST || '0.0.0.0', () => {
  console.log(`AutoPixelAI listening on port ${server.address().port}`);
});
process.on('SIGTERM', () => {
  demo.close();
  server.close();
});
