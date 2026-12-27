// Shared MongoDB connection for ADEZCLOUD (hub collections + engine collections).
// Set MONGODB_URI (or MONGO_URI) to enable; database name from the URI path,
// or MONGODB_DB, defaulting to "adezcloud". Never log the URI (it has credentials).
function normalizeUri(raw) {
  const m = String(raw || "").trim().match(/^(mongodb(?:\+srv)?:\/\/)([^:/?#@]+):(.+)@([^/?#]+)(.*)$/s);
  if (!m) return String(raw || "").trim();
  let pass = m[3];
  try { pass = decodeURIComponent(pass); } catch {}
  return m[1] + encodeURIComponent(m[2]) + ":" + encodeURIComponent(pass) + "@" + m[4] + m[5];
}
const URI = normalizeUri(process.env.MONGODB_URI || process.env.MONGO_URI || "");
let client = null, db = null, pending = null, failedAt = 0, lastError = null;

const configured = () => !!URI;

async function getMongo() {
  if (!URI) return null;
  if (db) return db;
  if (pending) return pending;
  if (failedAt && Date.now() - failedAt < 60000) throw lastError || new Error("MongoDB unavailable");
  pending = (async () => {
    const { MongoClient } = require("mongodb");
    client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000, maxPoolSize: 10 });
    await client.connect();
    await client.db("admin").command({ ping: 1 }).catch(() => {});
    const name = (process.env.MONGODB_DB || "").trim() || undefined;
    db = client.db(name && name !== "test" ? name : (dbNameFromUri() || "adezcloud"));
    failedAt = 0; lastError = null;
    return db;
  })();
  try { return await pending; }
  catch (e) {
    failedAt = Date.now(); lastError = e;
    if (client) client.close().catch(() => {});
    client = null; db = null;
    throw e;
  } finally { pending = null; }
}

function dbNameFromUri() {
  try {
    const p = new URL(URI).pathname.replace(/^\//, "").trim();
    return p && p !== "test" ? decodeURIComponent(p) : "";
  } catch { return ""; }
}

async function closeMongo() {
  if (client) await client.close().catch(() => {});
  client = null; db = null;
}

module.exports = { configured, getMongo, closeMongo, lastError: () => lastError };
