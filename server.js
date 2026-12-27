// ADEZ BOT HUB — built by Arnold Adez
// Adapted for Render: Postgres (DATABASE_URL) JSONB store instead of MongoDB.
require("dotenv").config();
const express = require("express"), fs = require("fs"), path = require("path"), bcrypt = require("bcryptjs"), jwt = require("jsonwebtoken"), crypto = require("crypto");
const { DATABASE_URL, JWT_SECRET, HEROKU_API_KEY, GITHUB_TOKEN, ADMIN_EMAIL = "adezx80@gmail.com", BASE_URL = "", PORT = 3000, COIN_PRICE = 1.39, CURRENCY = "KES" } = process.env;
const PAYSTACK_KEY = process.env.PAYSTACK_SECRET || process.env.PAYSTACK_SECRET_KEY || "";
let pool = null, dbReady = false, dbError = null;
const mem = new Map(), memColl = c => { if (!mem.has(c)) mem.set(c, new Map()); return mem.get(c); };
const DATA_FILE = process.env.DATA_FILE || path.join(process.env.DATA_DIR || __dirname, "data.json");
if (!DATABASE_URL) { try { const j = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); for (const [c, docs] of Object.entries(j)) for (const d of docs) memColl(c).set(d._id, d); console.log("ADEZ BOT HUB json store", DATA_FILE); } catch {} }
function persistFile() { if (DATABASE_URL) return; try { const o = {}; for (const [c, m] of mem) o[c] = [...m.values()]; fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); fs.writeFileSync(DATA_FILE, JSON.stringify(o)); } catch (e) { console.error("json persist", e.message); } }
if (DATABASE_URL) { const { Pool } = require("pg"); pool = new Pool({ connectionString: DATABASE_URL, ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false } }); }
async function initDb() {
  if (!pool) { dbReady = true; return; }
  for (let i = 0; i < 10; i++) try {
    await pool.query("CREATE TABLE IF NOT EXISTS adez_bot_hub_store(collection text NOT NULL,id text NOT NULL,data jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(collection,id))");
    dbReady = true; dbError = null; console.log("ADEZ BOT HUB db ready"); return;
  } catch (e) { dbError = e.message; console.error("db init retry", e.message); await new Promise(r => setTimeout(r, 3000)); }
}
const newId = () => crypto.randomBytes(12).toString("hex");
async function all(c) {
  if (pool && dbReady) return (await pool.query("SELECT data FROM adez_bot_hub_store WHERE collection=$1 ORDER BY created_at DESC", [c])).rows.map(x => x.data);
  return [...memColl(c).values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
async function getById(c, id) {
  if (!id) return null;
  if (pool && dbReady) return (await pool.query("SELECT data FROM adez_bot_hub_store WHERE collection=$1 AND id=$2", [c, String(id)])).rows[0]?.data || null;
  return memColl(c).get(String(id)) || null;
}
const findOne = async (c, p) => (await all(c)).find(p) || null;
async function save(c, doc) {
  if (pool && dbReady) await pool.query("INSERT INTO adez_bot_hub_store(collection,id,data) VALUES($1,$2,$3) ON CONFLICT(collection,id) DO UPDATE SET data=EXCLUDED.data", [c, doc._id, JSON.stringify(doc)]);
  else { memColl(c).set(doc._id, doc); persistFile(); }
  return doc;
}
const create = (c, o) => save(c, { _id: newId(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...o });
async function update(c, id, patch) { const cur = await getById(c, id); return cur ? save(c, { ...cur, ...patch, _id: cur._id, updatedAt: new Date().toISOString() }) : null; }
async function remove(c, id) { if (pool && dbReady) await pool.query("DELETE FROM adez_bot_hub_store WHERE collection=$1 AND id=$2", [c, String(id)]); else { memColl(c).delete(String(id)); persistFile(); } }
async function incCoins(uid, d) { const u = await getById("users", uid); return u ? update("users", uid, { coins: (u.coins || 0) + d }) : null; }
async function seed() {
  if (!dbReady) return;
  const bots = await all("bots");
  if (!bots.length) await create("bots", { name: "ADEZ XMD", desc: "WhatsApp MD bot by ADEZ Tech Nexus. 400+ commands, group tools, downloaders. Get SESSION_ID from the pair site.", repo: "https://github.com/adeztech2/baileys", branch: "main", pic: "", cost: 50, pairLink: "https://www.adezxmd.nx.kg" });
}
const PLANS = [{days:35,coins:50},{days:60,coins:100},{days:90,coins:150},{days:180,coins:300},{days:365,coins:600}];
const app = express();
app.use(express.json({ verify: (req, _, buf) => (req.raw = buf) }));
app.use(express.static("public"));
const wrap = f => (req, res) => f(req, res).catch(e => res.status(400).json({ error: e.message }));
const auth = admin => async (req, res, next) => { try { const { id } = jwt.verify((req.headers.authorization || "").slice(7), JWT_SECRET); req.user = await getById("users", id); if (!req.user || (admin && req.user.role !== "admin")) throw 0; next(); } catch { res.status(401).json({ error: "Unauthorized" }); } };
const token = u => jwt.sign({ id: u._id }, JWT_SECRET, { expiresIn: "7d" });
const pub = u => ({ id: u._id, _id: u._id, name: u.name, email: u.email, role: u.role, coins: u.coins || 0 });
const okUrl = s => !s || /^https?:\/\//i.test(s);
app.get("/api/health", (_, res) => res.json({ ok: true, app: "ADEZ BOT HUB", db: pool ? (dbReady ? "postgres" : "postgres-connecting") : "json-file", dbError, currency: CURRENCY, paystackConfigured: !!PAYSTACK_KEY, herokuConfigured: !!HEROKU_API_KEY }));
app.post("/api/auth/register", wrap(async (req, res) => {
  const { name, email, password, ref } = req.body || {};
  if (!name || !email || (password || "").length < 6) throw new Error("Name, email and 6+ char password required");
  const e = String(email).toLowerCase().trim();
  if (await findOne("users", u => u.email === e)) throw new Error("Email already registered");
  const u = await create("users", { name, email: e, hash: await bcrypt.hash(password, 10), coins: 0, referredBy: ref ? ((await findOne("users", u => u._id === String(ref) || u.email === String(ref).toLowerCase()))?._id || null) : null, role: e === String(ADMIN_EMAIL).toLowerCase() ? "admin" : "user" });
  res.json({ token: token(u) });
}));
app.post("/api/auth/login", wrap(async (req, res) => {
  const u = await findOne("users", x => x.email === String(req.body?.email || "").toLowerCase().trim());
  if (!u || !(await bcrypt.compare(req.body?.password || "", u.hash))) throw new Error("Invalid email or password");
  res.json({ token: token(u) });
}));
app.get("/api/me", auth(), (req, res) => res.json(pub(req.user)));
app.get("/api/config", (_, res) => res.json({ price: +COIN_PRICE, currency: CURRENCY, plans: PLANS }));
app.get("/api/stats", auth(), wrap(async (req, res) => {
  const deps = (await all("deps")).filter(d => d.user === req.user._id);
  const referrals = (await all("users")).filter(u => u.referredBy === req.user._id).length;
  res.json({ coins: req.user.coins || 0, totalBots: deps.length, activeBots: deps.filter(d => ["deploying","active","running"].includes(d.status)).length, referrals, recent: deps.slice(0,5) });
}));
app.get("/api/referral", auth(), wrap(async (req, res) => {
  const referrals = (await all("users")).filter(u => u.referredBy === req.user._id);
  res.json({ link: (BASE_URL || "") + "/?ref=" + req.user._id, count: referrals.length, commission: "coming soon" });
}));
app.get("/api/transactions", auth(), wrap(async (req, res) => res.json((await all("pays")).filter(x => x.user === req.user._id))));
app.patch("/api/settings", auth(), wrap(async (req, res) => {
  const patch = {};
  if (req.body.name) patch.name = String(req.body.name).slice(0,80);
  if (req.body.password) { if (String(req.body.password).length < 6) throw new Error("Password 6+ chars"); patch.hash = await bcrypt.hash(String(req.body.password), 10); }
  res.json(pub(await update("users", req.user._id, patch)));
}));
app.post("/api/recovery", auth(), wrap(async (req, res) => {
  const bot = await getById("bots", req.body.botId);
  const appName = String(req.body.appName || "").trim(), session = String(req.body.sessionId || "").trim();
  if (!bot || !appName || !session) throw new Error("Template, old app name and Session ID required");
  const dep = await create("deps", { user: req.user._id, bot: bot._id, botName: bot.name, appName, pairLink: bot.pairLink, status: HEROKU_API_KEY ? "recovering" : "pending-config", error: HEROKU_API_KEY ? "" : "Deployment target not configured — set HEROKU_API_KEY. Recovery recorded, no coins charged.", recovery: true, ownerNumber: String(req.body.ownerNumber || "") });
  res.json(dep);
}));
app.get("/api/bots", auth(), wrap(async (req, res) => { const b = await all("bots"); res.json(req.user.role === "admin" ? b : b.map(({ repo, pairLink, branch, ...r }) => r)); }));
const botFields = b => {
  if (!b.name || !b.repo || !(+b.cost >= 0)) throw new Error("Name, repo and cost required");
  if (!/github\.com\/[^/]+\/[^/]+/.test(b.repo)) throw new Error("Repo must be a GitHub URL");
  if (!okUrl(b.pic) || !okUrl(b.pairLink)) throw new Error("URLs must start with http(s)://");
  return { name: b.name, desc: b.desc, repo: b.repo.replace(/\.git$/, "").replace(/\/$/, ""), branch: b.branch || "main", pic: b.pic, cost: +b.cost, pairLink: b.pairLink };
};
app.post("/api/admin/bots", auth(true), wrap(async (req, res) => res.json(await create("bots", botFields(req.body)))));
app.put("/api/admin/bots/:id", auth(true), wrap(async (req, res) => { const b = await update("bots", req.params.id, botFields(req.body)); if (!b) throw new Error("Bot not found"); res.json(b); }));
app.delete("/api/admin/bots/:id", auth(true), wrap(async (req, res) => { await remove("bots", req.params.id); res.json({ ok: 1 }); }));
app.get("/api/admin/users", auth(true), wrap(async (_, res) => res.json((await all("users")).map(({ hash, ...u }) => u))));
app.post("/api/admin/users/:id/coins", auth(true), wrap(async (req, res) => {
  const n = Math.trunc(+req.body.amount); if (!n) throw new Error("Enter a non-zero amount");
  const u = await incCoins(req.params.id, n); if (!u) throw new Error("User not found"); res.json(pub(u));
}));
async function fetchEnv(bot) {
  if (!bot) throw new Error("Bot not found");
  const slug = bot.repo.match(/github\.com\/([^/]+\/[^/]+)/)[1];
  const headers = GITHUB_TOKEN ? { Authorization: "Bearer " + GITHUB_TOKEN } : {};
  for (const f of ["app.json", ".env.example", ".env.sample", "sample.env"]) {
    const r = await fetch(`https://raw.githubusercontent.com/${slug}/${bot.branch || "main"}/${f}`, { headers }).catch(() => null);
    if (!r || !r.ok) continue;
    const t = await r.text();
    if (f === "app.json") return Object.entries(JSON.parse(t).env || {}).map(([key, v]) => typeof v === "string" ? { key, desc: "", value: v, required: true } : { key, desc: v.description || "", value: v.value || "", required: v.required !== false });
    let desc = ""; const out = [];
    for (const line of t.split(/\r?\n/)) { const l = line.trim(); if (l.startsWith("#")) { desc = l.replace(/^#+\s*/, ""); continue; } const m = l.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/); if (m) { out.push({ key: m[1], desc, value: m[2].replace(/^["']|["']$/g, ""), required: false }); desc = ""; } }
    return out;
  }
  return [];
}
app.get("/api/bots/:id/env", auth(), wrap(async (req, res) => res.json(await fetchEnv(await getById("bots", req.params.id)))));
app.post("/api/deploy", auth(), wrap(async (req, res) => {
  const bot = await getById("bots", req.body.botId); if (!bot) throw new Error("Bot not found");
  const plan = PLANS.find(x => x.coins === Math.trunc(+req.body.planCoins)) || { days: 35, coins: bot.cost };
  const charge = plan.coins;
  const me = await getById("users", req.user._id);
  if (!me || (me.coins || 0) < charge) throw new Error("Not enough coins — top up wallet first");
  await incCoins(req.user._id, -charge);
  const env = {}; for (const [k, v] of Object.entries(req.body.env || {})) if (/^[A-Za-z0-9_]+$/.test(k)) env[k] = String(v);
  const appName = ("adez-" + bot.name.toLowerCase().replace(/[^a-z0-9]/g, "")).slice(0, 22) + "-" + crypto.randomBytes(3).toString("hex");
  const dep = await create("deps", { user: req.user._id, bot: bot._id, botName: bot.name, appName, pairLink: bot.pairLink, status: "deploying", planDays: plan.days, planCoins: charge });
  try {
    if (!HEROKU_API_KEY) throw new Error("Deployment target not configured — set HEROKU_API_KEY");
    const slug = bot.repo.match(/github\.com\/([^/]+\/[^/]+)/)[1];
    const r = await fetch("https://api.heroku.com/app-setups", { method: "POST", headers: { Authorization: "Bearer " + HEROKU_API_KEY, Accept: "application/vnd.heroku+json; version=3", "Content-Type": "application/json" }, body: JSON.stringify({ app: { name: appName }, source_blob: { url: `https://github.com/${slug}/tarball/${bot.branch || "main"}` }, overrides: { env } }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).message || "Deploy failed");
    res.json(dep);
  } catch (e) { await incCoins(req.user._id, charge); await update("deps", dep._id, { status: "failed", error: e.message }); throw e; }
}));
app.get("/api/deployments", auth(), wrap(async (req, res) => res.json((await all("deps")).filter(d => d.user === req.user._id))));
const PS = () => ({ Authorization: "Bearer " + PAYSTACK_KEY, "Content-Type": "application/json" });
app.post("/api/pay/init", auth(), wrap(async (req, res) => {
  if (!PAYSTACK_KEY) throw new Error("Payments not configured — set PAYSTACK_SECRET");
  const coins = Math.floor(+req.body.coins); if (!(coins >= 1)) throw new Error("Enter at least 1 coin");
  const amount = coins * COIN_PRICE;
  const r = await fetch("https://api.paystack.co/transaction/initialize", { method: "POST", headers: PS(), body: JSON.stringify({ email: req.user.email, amount: Math.round(amount * 100), currency: CURRENCY, callback_url: BASE_URL + "/" }) }).then(r => r.json());
  if (!r.status) throw new Error(r.message);
  await create("pays", { user: req.user._id, ref: r.data.reference, coins, amount, status: "pending" });
  res.json({ url: r.data.authorization_url });
}));
async function settle(ref) {
  const p = await findOne("pays", x => x.ref === ref && x.status === "pending"); if (!p) return;
  await update("pays", p._id, { status: "processing" });
  try {
    const v = await fetch("https://api.paystack.co/transaction/verify/" + encodeURIComponent(ref), { headers: PS() }).then(r => r.json());
    if (v.data?.status === "success" && v.data.amount === Math.round(p.amount * 100)) { await incCoins(p.user, p.coins); await update("pays", p._id, { status: "success" }); }
    else await update("pays", p._id, { status: "failed" });
  } catch { await update("pays", p._id, { status: "pending" }); }
}
app.get("/api/pay/verify", auth(), wrap(async (req, res) => { await settle(String(req.query.reference)); res.json({ ok: 1 }); }));
app.post("/api/pay/webhook", (req, res) => {
  const sig = crypto.createHmac("sha512", PAYSTACK_KEY || "").update(req.raw || "").digest("hex");
  if (!PAYSTACK_KEY || sig !== req.headers["x-paystack-signature"]) return res.sendStatus(401);
  if (req.body.event === "charge.success") settle(req.body.data.reference);
  res.sendStatus(200);
});
initDb().then(seed).catch(e => console.error(e));
app.listen(PORT, () => console.log("ADEZ BOT HUB on :" + PORT));
