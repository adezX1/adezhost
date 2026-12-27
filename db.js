// Data layer. Priority: MongoDB (MONGODB_URI) > Postgres (DATABASE_URL) > local JSON file.
// Engine collections live in Mongo as engine_<col> (+ engine_kv) so they never clash
// with the hub collections (hub_<col>) that share the same database.
// Everything is kept in memory for fast reads; changed documents are written back.
const fs = require('fs');
const path = require('path');

const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, 'db.json');
const COLS = ['users', 'projects', 'payments', 'templates', 'plans']; // arrays of documents, each with a unique string "id"

const db = { users: [], projects: [], payments: [], templates: [], plans: [], settings: {}, pending: {} };
let mode = 'json', pool = null, mongoDb = null, hashes = {}, kvHash = {}, timer = null, flushing = null, again = false;
const mongo = require('./mongo');

// Render's internal database URL needs no SSL; external hosts usually need it.
// Override with DATABASE_SSL=1 (force on) or DATABASE_SSL=0 (force off).
function sslFor(url) {
  if (process.env.DATABASE_SSL === '1') return { rejectUnauthorized: false };
  if (process.env.DATABASE_SSL === '0') return false;
  return /\.(render\.com|neon\.tech|supabase\.co)/.test(url) ? { rejectUnauthorized: false } : false;
}

const UPSERT = `INSERT INTO mh_docs (col, id, data) VALUES ($1, $2, $3)
                ON CONFLICT (col, id) DO UPDATE SET data = EXCLUDED.data`;

const mcol = c => mongoDb.collection('engine_' + c);

async function loadFromPostgres() {
  const { Pool } = require('pg');
  const pg = new Pool({ connectionString: process.env.DATABASE_URL, ssl: sslFor(process.env.DATABASE_URL), max: 2 });
  try {
    const out = { cols: {}, kv: {} };
    for (const c of COLS) {
      const r = await pg.query('SELECT data FROM mh_docs WHERE col = $1', [c]).catch(() => ({ rows: [] }));
      out.cols[c] = r.rows.map(x => x.data);
    }
    for (const k of ['settings', 'pending']) {
      const r = await pg.query('SELECT data FROM mh_docs WHERE col = $1 AND id = $2', ['kv', k]).catch(() => ({ rows: [] }));
      out.kv[k] = r.rows[0] ? r.rows[0].data : {};
    }
    return out;
  } finally { await pg.end().catch(() => {}); }
}

function loadFromFile() {
  const out = { cols: {}, kv: { settings: {}, pending: {} } };
  if (fs.existsSync(FILE)) {
    try {
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      for (const c of COLS) out.cols[c] = Array.isArray(j[c]) ? j[c] : [];
      for (const k of ['settings', 'pending']) out.kv[k] = j[k] || {};
    } catch {}
  }
  for (const c of COLS) if (!out.cols[c]) out.cols[c] = [];
  return out;
}

// One-time migration into Mongo: copies docs that are missing in Mongo
// ($setOnInsert, never overwrites), then records a marker so deleted
// docs are not resurrected on later boots.
async function migrateEngineToMongo() {
  const meta = mongoDb.collection('_adez_meta');
  if (await meta.findOne({ _id: 'engine-migration-v1' })) return;
  let src = process.env.DATABASE_URL ? await loadFromPostgres().catch(() => loadFromFile()) : loadFromFile();
  if (!COLS.some(c => (src.cols[c] || []).length)) src = loadFromFile();
  let copied = 0;
  for (const c of COLS) {
    const docs = (src.cols[c] || []).filter(d => d && d.id);
    if (!docs.length) continue;
    const r = await mcol(c).bulkWrite(docs.map(d => ({
      updateOne: { filter: { _id: String(d.id) }, update: { $setOnInsert: { ...d, _id: String(d.id) } }, upsert: true }
    })), { ordered: false });
    copied += r.upsertedCount || 0;
  }
  for (const k of ['settings', 'pending']) {
    if (src.kv[k] && Object.keys(src.kv[k]).length) {
      const r = await mongoDb.collection('engine_kv').updateOne(
        { _id: k }, { $setOnInsert: { _id: k, data: src.kv[k] } }, { upsert: true });
      copied += r.upsertedCount || 0;
    }
  }
  await meta.updateOne({ _id: 'engine-migration-v1' },
    { $set: { at: new Date().toISOString(), copied, from: process.env.DATABASE_URL ? 'postgres' : 'json-file' } },
    { upsert: true });
  if (copied) console.log('ADEZCLOUD engine: migrated', copied, 'doc(s) to MongoDB');
}

async function initMongo() {
  mongoDb = await mongo.getMongo();
  await migrateEngineToMongo();
  for (const c of COLS) {
    db[c] = (await mcol(c).find({}).toArray()).map(({ _id, ...d }) => ({ ...d, id: d.id || _id }));
    hashes[c] = new Map(db[c].map(x => [x.id, JSON.stringify(x)]));
  }
  for (const k of ['settings', 'pending']) {
    const r = await mongoDb.collection('engine_kv').findOne({ _id: k });
    db[k] = r ? r.data : {};
    kvHash[k] = JSON.stringify(db[k]);
  }
  mode = 'mongodb';
}

async function init() {
  if (mongo.configured()) {
    try { await initMongo(); return mode; }
    catch (e) { console.error('MongoDB engine init failed, falling back:', e.message); mongoDb = null; }
  }
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: sslFor(process.env.DATABASE_URL), max: 5 });
    await pool.query(`CREATE TABLE IF NOT EXISTS mh_docs (
      col text NOT NULL, id text NOT NULL, data jsonb NOT NULL, PRIMARY KEY (col, id))`);
    for (const c of COLS) {
      const r = await pool.query('SELECT data FROM mh_docs WHERE col = $1', [c]);
      db[c] = r.rows.map(x => x.data);
      hashes[c] = new Map(db[c].map(x => [x.id, JSON.stringify(x)]));
    }
    for (const k of ['settings', 'pending']) {
      const r = await pool.query('SELECT data FROM mh_docs WHERE col = $1 AND id = $2', ['kv', k]);
      db[k] = r.rows[0] ? r.rows[0].data : {};
      kvHash[k] = JSON.stringify(db[k]);
    }
    mode = 'postgres';
  } else if (fs.existsSync(FILE)) {
    Object.assign(db, JSON.parse(fs.readFileSync(FILE, 'utf8'))); for (const c of COLS) if (!Array.isArray(db[c])) db[c] = [];
  }
  return mode;
}

async function flushPostgres() {
  const client = await pool.connect();
  const nextHashes = {}, nextKv = {};
  try {
    await client.query('BEGIN');
    for (const c of COLS) {
      const prev = hashes[c], next = new Map(), seen = new Set();
      for (const doc of db[c]) {
        seen.add(doc.id);
        const h = JSON.stringify(doc);
        next.set(doc.id, h);
        if (prev.get(doc.id) !== h) await client.query(UPSERT, [c, doc.id, doc]);
      }
      for (const id of prev.keys()) {
        if (!seen.has(id)) await client.query('DELETE FROM mh_docs WHERE col = $1 AND id = $2', [c, id]);
      }
      nextHashes[c] = next;
    }
    for (const k of ['settings', 'pending']) {
      const h = JSON.stringify(db[k]);
      if (h !== kvHash[k]) await client.query(UPSERT, ['kv', k, db[k]]);
      nextKv[k] = h;
    }
    await client.query('COMMIT');
    // remember what is saved only after the transaction succeeded
    Object.assign(hashes, nextHashes);
    Object.assign(kvHash, nextKv);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function flushMongo() {
  const nextHashes = {}, nextKv = {};
  for (const c of COLS) {
    const prev = hashes[c], next = new Map(), seen = new Set(), ops = [];
    for (const doc of db[c]) {
      seen.add(doc.id);
      const h = JSON.stringify(doc);
      next.set(doc.id, h);
      if (prev.get(doc.id) !== h) ops.push({ replaceOne: { filter: { _id: String(doc.id) }, replacement: { ...doc, _id: String(doc.id) }, upsert: true } });
    }
    for (const id of prev.keys()) if (!seen.has(id)) ops.push({ deleteOne: { filter: { _id: String(id) } } });
    if (ops.length) await mcol(c).bulkWrite(ops, { ordered: false });
    nextHashes[c] = next;
  }
  for (const k of ['settings', 'pending']) {
    const h = JSON.stringify(db[k]);
    if (h !== kvHash[k]) await mongoDb.collection('engine_kv').replaceOne({ _id: k }, { _id: k, data: db[k] }, { upsert: true });
    nextKv[k] = h;
  }
  Object.assign(hashes, nextHashes);
  Object.assign(kvHash, nextKv);
}

function flushJson() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, FILE);
}

async function flush() {
  if (flushing) { again = true; return flushing; }
  flushing = (async () => {
    try { if (mode === 'mongodb') await flushMongo(); else if (mode === 'postgres') await flushPostgres(); else flushJson(); }
    catch (e) { console.error('DB write failed (will retry):', e.message); again = true; }
    flushing = null;
    if (again) { again = false; setTimeout(save, 2000); }
  })();
  return flushing;
}

function save() { clearTimeout(timer); timer = setTimeout(flush, 300); }
async function close() { clearTimeout(timer); await flush(); if (flushing) await flushing; if (pool) await pool.end(); }

module.exports = { db, save, flush, close, init, DATA, mode: () => mode };
