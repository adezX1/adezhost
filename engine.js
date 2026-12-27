// Deployment engine: project detection, git clone, install/build, static file storage,
// running services (Node web apps / bots), live logs, and the reverse proxy for services.
const { spawn } = require('child_process');
const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, save, DATA } = require('./db');
const { spawnJob, prepareDir } = require('./sandbox');

const DAY = 86400000, GB = 1024 ** 3;
const WORK = path.join(DATA, 'work'), STATIC = path.join(DATA, 'static'), NPM_CACHE = path.join(DATA, 'npm-cache'), NM_CACHE = path.join(DATA, 'nm-cache');
[WORK, STATIC, NPM_CACHE, NM_CACHE].forEach(d => fs.mkdirSync(d, { recursive: true }));
// 2 parallel builds: one bot installing no longer blocks every other deploy in the queue.
const BUILD_CONCURRENCY = Math.max(1, Number(process.env.BUILD_CONCURRENCY || 2));
const deployStats = { builds: 0, cacheHits: 0, cacheMisses: 0, skippedInstalls: 0, inPlaceUpdates: 0, lastDeployMs: null, lastCacheHit: null };
const MEM_MB = Number(process.env.SERVICE_MEMORY_MB || 384);

/* ---------- billing / quota helpers (shared with server.js) ---------- */
const now = () => Date.now();
const getPrice = () => Number(db.settings.price) || 70;                                         // KES per month
const getTrialDays = () => db.settings.trialDays === undefined ? 30 : Number(db.settings.trialDays);
const getStorageGB = () => db.settings.storageGB === undefined ? 8 : Number(db.settings.storageGB);
const expiry = u => Math.max(u.trialEndsAt || 0, u.paidUntil || 0);
const isActive = u => !!u && !u.blocked && u.verified && now() < expiry(u);
const quotaBytes = u => (u && u.storageGB !== undefined && u.storageGB !== null ? Number(u.storageGB) : getStorageGB()) * GB;
const usageBytes = userId => db.projects.filter(p => p.userId === userId).reduce((s, p) => s + (p.sizeBytes || 0), 0);

/* ---------- token encryption (GitHub access tokens) ---------- */
const KEY = crypto.createHash('sha256').update(process.env.ENCRYPTION_KEY || process.env.JWT_SECRET || 'dev-only-key').digest();
function encrypt(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
function decrypt(b64) {
  try {
    const b = Buffer.from(b64, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}

/* ---------- auto-detection of how to build / run a repository ---------- */
const BOT_DEPS = ['@whiskeysockets/baileys', 'baileys', '@adiwajshing/baileys', 'whatsapp-web.js', 'telegraf', 'node-telegram-bot-api', 'grammy', 'discord.js', 'eris'];
const STATIC_FW = [['vite', 'dist', 'Vite'], ['react-scripts', 'build', 'Create React App'], ['@vue/cli-service', 'dist', 'Vue CLI'], ['astro', 'dist', 'Astro'], ['parcel', 'dist', 'Parcel'], ['gatsby', 'public', 'Gatsby'], ['@11ty/eleventy', '_site', 'Eleventy']];
function detectConfig(pkg, files = []) {
  const base = { kind: 'static', framework: 'Static HTML', installCmd: '', buildCmd: '', startCmd: '', outputDir: '.', exposeWeb: false, notes: [] };
  if (!pkg) {
    if (!files.includes('index.html')) base.notes.push('No package.json or index.html found in the repository root. Set the commands manually.');
    return base;
  }
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }, sc = pkg.scripts || {};
  const has = n => Object.prototype.hasOwnProperty.call(deps, n);
  const install = 'npm install', build = sc.build ? 'npm run build' : '';
  if (has('next')) return { ...base, kind: 'service', framework: 'Next.js', installCmd: install, buildCmd: 'npm run build', startCmd: 'npm start', outputDir: '', exposeWeb: true, notes: ['Next.js builds need a lot of memory (about 2 GB).'] };
  const bot = BOT_DEPS.find(has);
  if (bot) return { ...base, kind: 'service', framework: 'Bot (' + bot + ')', installCmd: install, buildCmd: build, startCmd: sc.start ? 'npm start' : 'node ' + (pkg.main || 'index.js'), outputDir: '', exposeWeb: false };
  const fw = STATIC_FW.find(f => has(f[0]));
  if (fw) return { ...base, framework: fw[2], installCmd: install, buildCmd: build, outputDir: fw[1] };
  if (sc.start) return { ...base, kind: 'service', framework: has('express') ? 'Express' : 'Node.js', installCmd: install, buildCmd: build, startCmd: 'npm start', outputDir: '', exposeWeb: true };
  if (sc.build) return { ...base, framework: 'Static build', installCmd: install, buildCmd: build, outputDir: 'dist' };
  if (pkg.main) return { ...base, kind: 'service', framework: 'Node.js', installCmd: install, startCmd: 'node ' + pkg.main, outputDir: '', exposeWeb: true };
  return { ...base, framework: 'Static HTML', installCmd: '' };
}

/* ---------- live logs ---------- */
const logBufs = new Map(), subs = new Map();
// Every secret value of the platform (JWT secret, database URL, Paystack, GitHub, mail keys...) is hidden in logs.
// Only values of at least 8 characters are used, and public addresses (BASE_*, RENDER_*) are not hidden.
const SECRET_VALUES = Object.entries(process.env)
  .filter(([k, v]) => v && v.length >= 8 && /SECRET|PASSWORD|KEY|TOKEN|DATABASE|PSK|PASS/i.test(k) && !/^(BASE_|RENDER_)/.test(k))
  .map(([, v]) => v)
  .sort((a, b) => b.length - a.length);
const mask = s => {
  let out = String(s).replace(/(x-access-token:)[^@\s]+@/g, '$1***@');
  for (const v of SECRET_VALUES) out = out.split(v).join('***');
  return out;
};
function emit(id, ev) { for (const fn of subs.get(id) || []) { try { fn(ev); } catch {} } }
function log(id, text) {
  const arr = logBufs.get(id) || [];
  for (let l of String(text).split(/\r?\n/)) { if (!l) continue; l = mask(l); arr.push(l); emit(id, { line: l }); }
  while (arr.length > 3000) arr.shift();
  logBufs.set(id, arr);
}
function getLogs(p) { const mem = logBufs.get(p.id); return mem && mem.length ? mem : (p.lastLog ? p.lastLog.split('\n') : []); }
function subscribe(id, fn) { if (!subs.has(id)) subs.set(id, new Set()); subs.get(id).add(fn); return () => subs.get(id) && subs.get(id).delete(fn); }
function setStatus(p, status) { p.status = status; save(); emit(p.id, { status }); }

/* ---------- small utils ---------- */
const rmrf = p => { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
function walk(dir, skip = [], out = []) {
  for (const n of fs.readdirSync(dir)) {
    if (skip.includes(n) || n === '.git') continue;
    const f = path.join(dir, n); let st; try { st = fs.lstatSync(f); } catch { continue; }
    if (st.isSymbolicLink()) continue; // never follow links out of the project folder
    if (st.isDirectory()) walk(f, skip, out); else out.push({ file: f, rel: path.relative(dir, f), size: st.size });
  }
  return out;
}
function dirStats(dir, skip = []) {
  const files = []; (function w(d, base) {
    for (const n of fs.readdirSync(d)) {
      if (skip.includes(n) || n === '.git') continue;
      const f = path.join(d, n); let st; try { st = fs.lstatSync(f); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) w(f, base); else files.push(st.size);
    }
  })(dir, dir);
  return { files: files.length, bytes: files.reduce((a, b) => a + b, 0) };
}
function killTree(child, sig = 'SIGTERM') { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} } }
function freePort() { return new Promise((ok, no) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); s.on('error', no); }); }
function tryConnect(port) { return new Promise(ok => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); ok(true); }); s.on('error', () => ok(false)); }); }

/* ---------- static file storage: local disk, or Cloudflare R2 when configured ---------- */
const R2 = process.env.R2_BUCKET && process.env.CF_ACCOUNT_ID && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY;
let s3 = null, S3 = null;
if (R2) {
  S3 = require('@aws-sdk/client-s3');
  s3 = new S3.S3Client({ region: 'auto', endpoint: `https://${process.env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`, credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY }, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
}
const mime = (() => { try { return require('mime-types'); } catch { return { lookup: () => false }; } })();
const storeMode = () => R2 ? 'r2' : 'disk';
async function storeRemove(p) {
  if (!R2) return rmrf(path.join(STATIC, p.id));
  let token;
  do {
    const l = await s3.send(new S3.ListObjectsV2Command({ Bucket: process.env.R2_BUCKET, Prefix: `static/${p.id}/`, ContinuationToken: token }));
    if (l.Contents && l.Contents.length) await s3.send(new S3.DeleteObjectsCommand({ Bucket: process.env.R2_BUCKET, Delete: { Objects: l.Contents.map(o => ({ Key: o.Key })), Quiet: true } }));
    token = l.IsTruncated ? l.NextContinuationToken : undefined;
  } while (token);
}
async function storePut(p, dir) {
  await storeRemove(p);
  if (!R2) { fs.cpSync(dir, path.join(STATIC, p.id), { recursive: true, dereference: false }); return; }
  const files = walk(dir);
  for (let i = 0; i < files.length; i += 10) {
    await Promise.all(files.slice(i, i + 10).map(f => s3.send(new S3.PutObjectCommand({ Bucket: process.env.R2_BUCKET, Key: `static/${p.id}/${f.rel.split(path.sep).join('/')}`, Body: fs.readFileSync(f.file), ContentType: mime.lookup(f.rel) || 'application/octet-stream' }))));
  }
}
async function storeGet(p, rel) { // -> { stream, size, type } | null
  if (!R2) {
    const base = path.join(STATIC, p.id), f = path.resolve(base, rel);
    if (!f.startsWith(base + path.sep)) return null;
    let st; try { st = fs.statSync(f); } catch { return null; }
    if (!st.isFile()) return null;
    return { stream: fs.createReadStream(f), size: st.size, type: mime.lookup(f) || 'application/octet-stream' };
  }
  try {
    const o = await s3.send(new S3.GetObjectCommand({ Bucket: process.env.R2_BUCKET, Key: `static/${p.id}/${rel}` }));
    return { stream: o.Body, size: o.ContentLength, type: o.ContentType || mime.lookup(rel) || 'application/octet-stream' };
  } catch { return null; }
}

/* ---------- running commands ---------- */
function buildEnv(p, dir, runtime, port) {
  const e = { PATH: process.env.PATH, HOME: dir, CI: 'true', FORCE_COLOR: '0', npm_config_cache: NPM_CACHE, npm_config_fund: 'false', npm_config_audit: 'false', npm_config_update_notifier: 'false', npm_config_progress: 'false', npm_config_maxsockets: '50', npm_config_fetch_retries: '2' };
  e.PUPPETEER_SKIP_DOWNLOAD = '1'; e.PUPPETEER_SKIP_CHROMIUM_DOWNLOAD = '1'; // big browser downloads are skipped unless the project sets them
  for (const v of p.env || []) if (v && v.key) e[v.key] = String(v.value ?? '');
  if (runtime) { e.NODE_ENV = 'production'; e.PORT = String(port); e.HOST = '0.0.0.0'; e.NODE_OPTIONS = `--max-old-space-size=${MEM_MB}`; }
  return e;
}
// Uses npm ci when the repository has a lockfile (faster and repeatable), with a fallback to npm install.
// Adds quiet-safe flags so the logs show progress instead of silence.
function lockAware(cmd, dir) {
  const m = cmd.match(/^(cd ([^&]+?) && )?(npm install)(.*)$/);
  if (!m) return cmd;
  const sub = m[2] ? m[2].trim() : '';
  const hasLock = fs.existsSync(path.join(dir, sub, 'package-lock.json'));
  const flags = ' --no-audit --no-fund --loglevel=error --prefer-offline' + m[4];
  const prefix = m[1] || '';
  return hasLock ? `${prefix}npm ci${flags} || ${prefix}npm install${flags}` : `${prefix}npm install${flags}`;
}
function sh(cmd, { cwd, env, id, timeoutMs, label = 'command' }) {
  return new Promise(resolve => {
    log(id, '$ ' + cmd);
    const started = now();
    const beat = setInterval(() => log(id, `… ${label} is still working (${Math.round((now() - started) / 1000)}s so far). Big packages can take several minutes.`), 60000);
    const child = spawnJob('sh', ['-c', cmd], { cwd, env, detached: true, id });
    const t = setTimeout(() => {
      log(id, `✖ ${label} stopped after ${Math.round(timeoutMs / 60000)} minutes. The lines above show the last step it reached.`);
      killTree(child, 'SIGKILL');
    }, timeoutMs);
    const done = () => { clearTimeout(t); clearInterval(beat); };
    child.stdout.on('data', d => log(id, d)); child.stderr.on('data', d => log(id, d));
    child.on('error', e => { done(); log(id, 'Error: ' + e.message); resolve(1); });
    child.on('close', code => { done(); resolve(code === null ? 1 : code); });
  });
}
function gitClone(p, token, dest) {
  return new Promise(resolve => {
    const plain = p.repoUrl || `https://github.com/${p.repo}.git`;
    const url = token && /^https:\/\/github\.com\//.test(plain) ? plain.replace('https://', `https://x-access-token:${token}@`) : plain;
    const args = ['clone', '--depth', '1', '--single-branch', '--no-tags'];
    if (p.branch) args.push('--branch', p.branch);
    args.push(url, dest);
    log(p.id, `$ git clone --depth 1 --single-branch ${p.branch ? '--branch ' + p.branch + ' ' : ''}${plain}`);
    const c = spawnJob('git', args, { cwd: path.dirname(dest), env: { GIT_TERMINAL_PROMPT: '0', HOME: '/tmp' }, detached: false, id: p.id });
    c.stdout.on('data', d => log(p.id, d)); c.stderr.on('data', d => log(p.id, d));
    c.on('error', e => { log(p.id, 'Error: ' + e.message); resolve(1); });
    c.on('close', code => resolve(code === null ? 1 : code));
  });
}

/* ---------- fast deploy: node_modules cache + in-place update ---------- */
// Cache key = package.json + lockfile contents + node version. Same template deployed
// again (any user) reuses the already-installed node_modules via symlink: no npm install.
function pkgHash(dir) {
  const h = crypto.createHash('sha256'); let found = false;
  for (const f of ['package.json', 'package-lock.json', 'npm-shrinkwrap.json']) {
    try { h.update(f); h.update(fs.readFileSync(path.join(dir, f))); found = true; } catch {}
  }
  if (!found) return null;
  h.update(process.version);
  return h.digest('hex').slice(0, 32);
}
const nmLocks = new Map(); // cacheKey -> promise, so parallel deploys of one template install once
async function withNmLock(key, fn) {
  while (nmLocks.has(key)) { try { await nmLocks.get(key); } catch {} }
  let release; const gate = new Promise(r => release = r);
  nmLocks.set(key, gate);
  try { return await fn(); } finally { nmLocks.delete(key); release(); }
}
function linkNodeModules(dir, cacheDir) {
  const dest = path.join(dir, 'node_modules');
  rmrf(dest);
  try { fs.symlinkSync(cacheDir, dest, 'junction'); return true; } catch { return false; }
}
// After a real install, move node_modules into the cache (instant rename, same disk)
// and symlink it back, so the next deploy of this template skips install entirely.
function stashNodeModules(dir, cacheDir, id) {
  const src = path.join(dir, 'node_modules');
  try {
    if (!fs.existsSync(src) || fs.lstatSync(src).isSymbolicLink()) return;
    if (fs.existsSync(cacheDir)) { linkNodeModules(dir, cacheDir); return; }
    fs.renameSync(src, cacheDir);
    if (!linkNodeModules(dir, cacheDir)) { fs.renameSync(cacheDir, src); return; }
    log(id, 'Saved node_modules to cache: next deploy of this bot skips install.');
  } catch (e) { log(id, 'Cache save skipped: ' + e.message); }
}
function gitRun(p, args, cwd) {
  return new Promise(resolve => {
    const c = spawnJob('git', args, { cwd, env: { GIT_TERMINAL_PROMPT: '0', HOME: '/tmp' }, detached: false, id: p.id });
    let out = '';
    c.stdout.on('data', d => out += d); c.stderr.on('data', d => log(p.id, d));
    c.on('error', () => resolve({ code: 1, out }));
    c.on('close', code => resolve({ code: code === null ? 1 : code, out }));
  });
}
// Redeploy of an existing bot: fetch only the new commit into its current folder
// instead of cloning + installing from zero. Session/auth files are preserved.
async function updateInPlace(p, token) {
  const dir = p.dir;
  if (!dir || !fs.existsSync(path.join(dir, '.git'))) return null;
  const plain = p.repoUrl || `https://github.com/${p.repo}.git`;
  const url = token && /^https:\/\/github\.com\//.test(plain) ? plain.replace('https://', `https://x-access-token:${token}@`) : plain;
  const branch = p.branch || 'main';
  const beforeHash = pkgHash(dir);
  log(p.id, '$ git fetch --depth 1 origin ' + branch + ' (fast update, no re-clone)');
  await gitRun(p, ['remote', 'set-url', 'origin', url], dir);
  const f = await gitRun(p, ['fetch', '--depth', '1', '--no-tags', 'origin', branch], dir);
  if (f.code !== 0) { log(p.id, 'Fast update failed, falling back to full clone.'); return null; }
  const r = await gitRun(p, ['reset', '--hard', 'FETCH_HEAD'], dir);
  if (r.code !== 0) return null;
  // Remove files deleted upstream, but never bot session/auth data or node_modules.
  await gitRun(p, ['clean', '-fd', '-e', 'node_modules', '-e', 'session', '-e', 'sessions', '-e', 'auth', '-e', 'auth_info*', '-e', '.wwebjs_auth', '-e', '.wwebjs_cache', '-e', 'creds.json', '-e', '*.session'], dir);
  const afterHash = pkgHash(dir);
  deployStats.inPlaceUpdates++;
  return { dir, depsUnchanged: !!beforeHash && beforeHash === afterHash && fs.existsSync(path.join(dir, 'node_modules')) };
}

/* ---------- services (Node web apps and bots) ---------- */
const procs = new Map(), ports = new Map();
const isRunning = id => procs.has(id);
const portOf = id => ports.get(id);
const startedAt = id => (procs.get(id) || {})._started || null;
function stopService(id) {
  const c = procs.get(id);
  if (!c) return;
  c._stopped = true; killTree(c);
  setTimeout(() => killTree(c, 'SIGKILL'), 5000);
  procs.delete(id);
}
async function waitReady(p, child, port) {
  if (!p.exposeWeb) { await sleep(1200); if (procs.get(p.id) !== child) throw new Error('The process exited right after starting. Check the logs above.'); return; }
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    if (procs.get(p.id) !== child) throw new Error('The process exited before it started listening. Check the logs above.');
    if (await tryConnect(port)) return;
    await sleep(500);
  }
  stopService(p.id);
  throw new Error(`Your app did not start listening on port ${port} within 90 seconds. Make sure it listens on process.env.PORT.`);
}
async function startService(p) {
  stopService(p.id);
  const port = await freePort();
  ports.set(p.id, port);
  const child = spawnJob('sh', ['-c', p.startCmd], { cwd: p.dir, env: buildEnv(p, p.dir, true, port), detached: true, id: p.id });
  child._started = now();
  procs.set(p.id, child);
  log(p.id, `$ ${p.startCmd}   (PORT=${port})`);
  child.stdout.on('data', d => log(p.id, d)); child.stderr.on('data', d => log(p.id, d));
  child.on('error', e => log(p.id, 'Error: ' + e.message));
  child.on('close', code => {
    if (procs.get(p.id) === child) procs.delete(p.id);
    if (child._stopped) return;
    log(p.id, `Process exited (code ${code})`);
    p.restarts = (p.restarts || 0) + 1; p.lastExit = { code, at: now() }; save();
    if (p.desired !== 'stopped' && (child._autoTry || 0) < 5 && ['live', 'crashed'].includes(p.status)) {
      log(p.id, 'Restarting in 5 seconds…');
      setTimeout(() => {
        if (procs.has(p.id) || p.desired === 'stopped') return;
        startService(p).then(() => setStatus(p, 'live')).catch(e => { log(p.id, '✖ ' + e.message); setStatus(p, 'crashed'); });
      }, 5000);
    } else if (p.status === 'live') setStatus(p, 'crashed');
  });
  await waitReady(p, child, port);
}
function proxy(p, req, res) {
  const port = ports.get(p.id);
  if (!port || !procs.has(p.id)) return res.status(503).send('This service is not running right now.');
  const headers = { ...req.headers, 'x-forwarded-for': req.ip, 'x-forwarded-proto': req.protocol, 'x-forwarded-host': req.headers.host };
  const pr = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers }, up => { res.writeHead(up.statusCode, up.headers); up.pipe(res); });
  pr.on('error', () => { if (!res.headersSent) res.status(502).send('Bad gateway: your app is not responding.'); else res.end(); });
  req.pipe(pr);
}

/* ---------- deployments ---------- */
const queue = [], inFlight = new Set(); let running = 0;
function pump() {
  while (running < BUILD_CONCURRENCY && queue.length) {
    const job = queue.shift(); running++;
    job().catch(e => console.error('deploy crashed', e)).finally(() => { running--; inFlight.delete(job.pid); pump(); });
  }
}
function enqueueDeploy(p) {
  if (inFlight.has(p.id)) return false; // already queued or building
  inFlight.add(p.id); p._queuedAt = now(); setStatus(p, 'queued');
  const job = () => runDeploy(p); job.pid = p.id; queue.push(job); pump();
  return true;
}
function resolveOutput(dir, outputDir) {
  const cands = [];
  if (outputDir) cands.push(outputDir);
  cands.push('dist', 'build', 'out', 'public', '.');
  for (const c of cands) {
    const f = path.resolve(dir, c);
    if ((f === path.resolve(dir) || f.startsWith(path.resolve(dir) + path.sep)) && fs.existsSync(path.join(f, 'index.html'))) return f;
  }
  return null;
}
async function runDeploy(p) {
  const id = p.id, owner = db.users.find(u => u.id === p.userId);
  const token = owner && owner.ghToken ? decrypt(owner.ghToken) : null;
  const dir = path.join(WORK, id, 'd' + Date.now());
  prepareDir(path.dirname(dir), p.id);
  logBufs.set(id, []); p.lastError = null; setStatus(p, 'building');
  const t0 = now(), took = label => log(id, `⏱ ${label}: ${((now() - t0) / 1000).toFixed(1)}s since start`);
  if (p._queuedAt && t0 - p._queuedAt > 2000) log(id, `Waited ${((t0 - p._queuedAt) / 1000).toFixed(0)}s in the queue before this build started.`);
  log(id, `▲ Deploying ${p.repo || p.repoUrl} (${p.branch || 'default branch'})`);
  const quotaCheck = size => {
    if (!owner) return;
    const used = usageBytes(owner.id) - (p.sizeBytes || 0), q = quotaBytes(owner);
    if (used + size > q) throw new Error(`Storage limit reached: this project needs ${fmt(size)} but you only have ${fmt(Math.max(0, q - used))} left (limit ${(q / GB).toFixed(1)} GB).`);
  };
  let workDir = dir, reused = null;
  try {
    if (p.kind !== 'static' && p.dir && fs.existsSync(path.join(p.dir, '.git'))) { stopService(id); reused = await updateInPlace(p, token).catch(() => null); }
    if (reused) { workDir = reused.dir; took('repository updated in place'); }
    else {
      if (await gitClone(p, token, dir) !== 0) throw new Error('Could not clone the repository. Check the name and branch. For private repositories, connect GitHub first.');
      if (p.kind === 'static') rmrf(path.join(dir, '.git')); // services keep .git for fast in-place updates
      took('repository downloaded');
    }
    const env = buildEnv(p, workDir, false);
    const isDefaultInstall = !p.installCmd || /^\s*npm install\s*$/.test(p.installCmd);
    if (reused && reused.depsUnchanged && isDefaultInstall) {
      deployStats.skippedInstalls++; deployStats.lastCacheHit = true;
      log(id, 'Dependencies unchanged: install skipped.');
    } else if (p.installCmd && isDefaultInstall && pkgHash(workDir)) {
      const key = pkgHash(workDir), cacheDir = path.join(NM_CACHE, key);
      await withNmLock(key, async () => {
        if (fs.existsSync(cacheDir) && fs.readdirSync(cacheDir).length) {
          if (linkNodeModules(workDir, cacheDir)) {
            deployStats.cacheHits++; deployStats.lastCacheHit = true;
            log(id, 'node_modules cache hit: install skipped.');
            return;
          }
        }
        deployStats.cacheMisses++; deployStats.lastCacheHit = false;
        try { if (fs.lstatSync(path.join(workDir, 'node_modules')).isSymbolicLink()) rmrf(path.join(workDir, 'node_modules')); } catch {}
        if (await sh(lockAware(p.installCmd, workDir), { cwd: workDir, env, id, timeoutMs: 15 * 60000, label: 'install' }) !== 0) throw new Error('The install command failed. The lines above show the package or error that stopped it.');
        stashNodeModules(workDir, cacheDir, id);
      });
    } else if (p.installCmd && (function(){ try { if (fs.lstatSync(path.join(workDir,'node_modules')).isSymbolicLink()) rmrf(path.join(workDir,'node_modules')); } catch {} return true; })() && await sh(lockAware(p.installCmd, workDir), { cwd: workDir, env, id, timeoutMs: 15 * 60000, label: 'install' }) !== 0) throw new Error('The install command failed. The lines above show the package or error that stopped it.');
    took('install finished');
    if (p.buildCmd && await sh(p.buildCmd, { cwd: workDir, env, id, timeoutMs: 15 * 60000, label: 'build' }) !== 0) throw new Error('The build command failed. The lines above show the error.');
    took('build finished');
    if (p.kind === 'static') {
      const out = resolveOutput(workDir, p.outputDir);
      if (!out) throw new Error(`No index.html found in "${p.outputDir || '.'}". Set the correct Output Directory in the project settings.`);
      const st = dirStats(out); quotaCheck(st.bytes);
      log(id, `Uploading ${st.files} files (${fmt(st.bytes)})…`);
      stopService(id);
      await storePut(p, out);
      p.sizeBytes = st.bytes; p.files = st.files;
      rmrf(path.join(WORK, id));
    } else {
      if (!p.startCmd) throw new Error('A start command is required for services.');
      const st = dirStats(workDir, ['node_modules']); quotaCheck(st.bytes);
      const old = p.dir; p.dir = workDir; p.sizeBytes = st.bytes; p.files = st.files;
      await startService(p);
      if (old && old !== workDir) rmrf(old);
    }
    took('uploaded and ready');
    p.lastDeployAt = now(); p.restarts = 0; p.lastDeployMs = now() - t0; deployStats.builds++; deployStats.lastDeployMs = p.lastDeployMs; log(id, `✔ Deployment ready in ${(p.lastDeployMs / 1000).toFixed(1)}s`);
    setStatus(p, 'live');
  } catch (e) {
    log(id, '✖ ' + e.message); p.lastError = e.message; setStatus(p, 'failed');
    if (!reused && p.dir !== dir) rmrf(dir);
  } finally { p.lastLog = (logBufs.get(id) || []).slice(-500).join('\n').slice(-60000); save(); }
}
async function removeProject(p) {
  stopService(p.id); subs.delete(p.id); logBufs.delete(p.id);
  await storeRemove(p).catch(e => console.error('store remove', e.message));
  setTimeout(() => rmrf(path.join(WORK, p.id)), 3000);
}
const hubActive = p => !p.planEndsAt || now() < p.planEndsAt;
function resumeProject(p) { // start a service again after payment / admin resume (rebuilds if its files are gone)
  const o = db.users.find(u => u.id === p.userId);
  if (p.hubManaged ? !hubActive(p) : !isActive(o)) return;
  if (p.adminSuspended || p.kind !== 'service' || p.desired === 'stopped' || procs.has(p.id) || ['queued', 'building'].includes(p.status)) return;
  if (p.dir && fs.existsSync(p.dir)) startService(p).then(() => setStatus(p, 'live')).catch(e => { log(p.id, '✖ ' + e.message); setStatus(p, 'failed'); });
  else enqueueDeploy(p);
}
function boot() { // ADEZ HOSTING: only resume hosting-managed bots (old ADEZ HOST projects stay untouched)
  for (const p of db.projects) {
    if (!p.hubManaged || !hubActive(p) || p.adminSuspended) continue;
    if (['queued', 'building'].includes(p.status)) { enqueueDeploy(p); continue; }
    if (p.kind === 'service' && p.desired !== 'stopped') resumeProject(p);
  }
}
function enforce() { // stop services of people who did not pay or were suspended
  for (const p of db.projects) {
    if (!procs.has(p.id)) continue;
    const o = db.users.find(u => u.id === p.userId);
    if (p.hubManaged ? (!hubActive(p) || p.adminSuspended) : (!isActive(o) || p.adminSuspended)) { log(p.id, 'Stopped: plan expired or suspended by an admin.'); stopService(p.id); if (p.hubManaged) setStatus(p, 'stopped'); }
  }
}

module.exports = { detectConfig, encrypt, decrypt, now, DAY, GB, getPrice, getTrialDays, getStorageGB, isActive, expiry, quotaBytes, usageBytes,
  getLogs, subscribe, log, enqueueDeploy, runDeploy, removeProject, resumeProject, boot, enforce, stopService, startService, isRunning, portOf, startedAt, proxy,
  storeGet, storeMode, setStatus, hubActive, WORK, STATIC, deployStats, BUILD_CONCURRENCY };
