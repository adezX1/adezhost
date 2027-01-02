// ADEZGAINS — built by Arnold Adez
// SMM services only: wallet/top-up, SMM orders, support, earn/referral.
// Hosting data: MongoDB (MONGODB_URI) > Postgres (DATABASE_URL) JSONB > JSON file fallback (Pxxl).
require("dotenv").config();
const authCodes = require("./auth-codes"); // email verification + reset codes (hash-only storage)
const express = require("express"), fs = require("fs"), path = require("path"), bcrypt = require("bcryptjs"), jwt = require("jsonwebtoken"), crypto = require("crypto");
const { DATABASE_URL, JWT_SECRET, ADMIN_EMAIL = "adezx80@gmail.com", BASE_URL = "", PORT = 3000, COIN_PRICE = 1, CURRENCY = "KES" } = process.env;
// JWT secret: use the JWT_SECRET env var when set (Render). Hosts without it
// (Pxxl) get a generated secret persisted next to the data file, so login
// tokens survive restarts instead of failing with
// "secretOrPrivateKey must have a value". If the disk is read-only the
// generated secret stays in memory (users re-login after a restart).
const JWT_SECRET_FILE = process.env.JWT_SECRET_FILE || path.join(process.env.DATA_DIR || __dirname, ".jwt-secret");
function loadJwtSecret() {
  const env = String(JWT_SECRET || "").trim();
  if (env) return { secret: env, source: "env" };
  try { const saved = fs.readFileSync(JWT_SECRET_FILE, "utf8").trim(); if (saved.length >= 32) return { secret: saved, source: "file" }; } catch {}
  const generated = crypto.randomBytes(48).toString("hex");
  try { fs.mkdirSync(path.dirname(JWT_SECRET_FILE), { recursive: true }); fs.writeFileSync(JWT_SECRET_FILE, generated + "\n", { mode: 0o600 }); return { secret: generated, source: "generated-file" }; }
  catch { return { secret: generated, source: "generated-memory" }; }
}
const { secret: JWT_KEY, source: JWT_KEY_SOURCE } = loadJwtSecret();
if (JWT_KEY_SOURCE !== "env") console.log("ADEZGAINS JWT_SECRET env not set — using " + JWT_KEY_SOURCE + " secret; set JWT_SECRET env to pin it");
// Super admins: ADMIN_EMAILS (comma-separated) + ADMIN_EMAIL, always including Arnold's two emails.
const SUPER_ADMIN_EMAILS = [...new Set(["adezx80@gmail.com", "adeznexus@gmail.com", "adeztech1@gmail.com", "admin@adez.com", ADMIN_EMAIL, ...(process.env.ADMIN_EMAILS || "").split(",")].map(x => String(x || "").toLowerCase().trim()).filter(Boolean))];
const isSuperAdminEmail = e => SUPER_ADMIN_EMAILS.includes(String(e || "").toLowerCase().trim());
const GH_ID=(process.env.GITHUB_CLIENT_ID||"").trim(), GH_SECRET=(process.env.GITHUB_CLIENT_SECRET||"").trim();
const GO_ID=(process.env.GOOGLE_CLIENT_ID||"").trim(), GO_SECRET=(process.env.GOOGLE_CLIENT_SECRET||"").trim();
const MAIL_OK=true; // code mail via ADEZ MAIL site-otp (no key needed) or MAIL_ADMIN_KEY
const BOOST_URL=(process.env.BOOSTING_API_URL||"").trim(), BOOST_KEY=(process.env.BOOSTING_API_KEY||"").trim();
const BOOST_MARKUP=Math.max(1,Number(process.env.BOOSTING_MARKUP)||1.3); // legacy multiplier, default +30% profit
const BOOST_PROFIT_PERCENT=Math.min(1000,Math.max(0,process.env.BOOSTING_PROFIT_PERCENT!==undefined?Number(process.env.BOOSTING_PROFIT_PERCENT)||0:(BOOST_MARKUP-1)*100)); // admin profit %, default 30
const BOOST_COIN_RATE=Math.max(0.0001,Number(process.env.BOOSTING_COIN_RATE)||1); // provider-currency units -> KSh
const USD_KSH=136.0078; // KSh per USD (wallet is KSh; USD shown secondary)
const LEGACY_CENTS=139; // pre-KSh wallet unit was worth KSh 1.39; migration only
const fmtKsh=c=>"KSh "+(Number(c||0)/100).toFixed(2);
const boostCurrencyOf=(d,url)=>{const c=String((d&&d.boostingCurrency)||process.env.BOOSTING_CURRENCY||"").toUpperCase();if(c==="USD"||c==="KES")return c;return /mrsmm\.org/i.test(url||"")?"USD":"KES"}; // MrSMM rates are USD/1000, Delix rates are KSh/1000
const TOPUP_PACKAGES=[{ksh:139,bonusKsh:0},{ksh:278,bonusKsh:0},{ksh:695,bonusKsh:0},{ksh:1390,bonusKsh:347.50},{ksh:2780,bonusKsh:695},{ksh:4170,bonusKsh:1042.50}].map(x=>({...x,creditCents:Math.round((x.ksh+x.bonusKsh)*100),usd:+(x.ksh/USD_KSH).toFixed(2)}));
const creditCentsForKsh=a=>{const pk=TOPUP_PACKAGES.find(x=>Math.abs(x.ksh-Number(a))<0.01);return pk?pk.creditCents:Math.round(Number(a)*100)};
const boostConfigured=()=>!!(BOOST_URL&&BOOST_KEY);
const oauthStates=new Map();
const baseOf=req=>(BASE_URL||`${req.protocol}://${req.get("host")}`).replace(/\/$/,"");
let pool = null, mongoDb = null, dbMode = 'json-file', dbReady = false, dbError = null;
const mongo = require('./mongo');
const HUB_COLLS = ['users','coupons','pays','boostOrders','notifications','settings','supportChats','earnClaims'];
const mcol = c => mongoDb.collection('hub_' + c);
const mem = new Map(), memColl = c => { if (!mem.has(c)) mem.set(c, new Map()); return mem.get(c); };
const DATA_FILE = process.env.DATA_FILE || path.join(process.env.DATA_DIR || __dirname, "data.json");
if (!DATABASE_URL || mongo.configured()) { try { const j = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); for (const [c, docs] of Object.entries(j)) for (const d of docs) memColl(c).set(d._id, d); console.log("ADEZGAINS json store", DATA_FILE); } catch {} }
function persistFile() { if (dbMode !== 'json-file') return; try { const o = {}; for (const [c, m] of mem) o[c] = [...m.values()]; fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); fs.writeFileSync(DATA_FILE, JSON.stringify(o)); } catch (e) { console.error("json persist", e.message); } }
if (DATABASE_URL) { const { Pool } = require("pg"); pool = new Pool({ connectionString: DATABASE_URL, ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false } }); }
async function initPostgres() {
  for (let i = 0; i < 10; i++) try {
    await pool.query("CREATE TABLE IF NOT EXISTS adez_bot_hub_store(collection text NOT NULL,id text NOT NULL,data jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(collection,id))");
    dbMode = 'postgres'; dbReady = true; dbError = null; console.log("ADEZGAINS db ready (postgres)"); return true;
  } catch (e) { dbError = e.message; console.error("db init retry", e.message); await new Promise(r => setTimeout(r, 3000)); }
  return false;
}
// One-time migration into Mongo: copies docs missing in Mongo ($setOnInsert,
// never overwrites), from Postgres if configured else the JSON file, then a
// marker stops deleted docs being resurrected on later boots.
async function migrateHubToMongo() {
  const meta = mongoDb.collection('_adez_meta');
  if (await meta.findOne({ _id: 'hub-migration-v1' })) return;
  const byColl = {};
  if (pool) {
    try {
      const rows = (await pool.query("SELECT collection,data FROM adez_bot_hub_store")).rows;
      for (const r of rows) (byColl[r.collection] = byColl[r.collection] || []).push(r.data);
    } catch (e) { console.error('hub migration: postgres read failed', e.message); }
  }
  if (!Object.keys(byColl).length) for (const [c, docs] of mem) byColl[c] = [...docs.values()];
  let copied = 0;
  for (const [c, docs] of Object.entries(byColl)) {
    const valid = (docs || []).filter(d => d && d._id);
    if (!valid.length) continue;
    const r = await mcol(c).bulkWrite(valid.map(d => ({
      updateOne: { filter: { _id: String(d._id) }, update: { $setOnInsert: { ...d, _id: String(d._id) } }, upsert: true }
    })), { ordered: false });
    copied += r.upsertedCount || 0;
  }
  await meta.updateOne({ _id: 'hub-migration-v1' },
    { $set: { at: new Date().toISOString(), copied, from: pool ? 'postgres' : 'json-file' } }, { upsert: true });
  if (copied) console.log('ADEZGAINS hub: migrated', copied, 'doc(s) to MongoDB');
}
async function initDb() {
  if (mongo.configured()) {
    for (let i = 0; i < 3; i++) try {
      mongoDb = await mongo.getMongo();
      await migrateHubToMongo();
      dbMode = 'mongodb'; dbReady = true; dbError = null;
      console.log('ADEZGAINS db ready (mongodb)');
      return;
    } catch (e) {
      dbError = e.message; mongoDb = null;
      console.error('MongoDB init failed' + (i < 2 ? ', retrying' : ', falling back') + ':', e.message);
      if (i < 2) await new Promise(r => setTimeout(r, 2000));
    }
  }
  if (pool) { if (await initPostgres()) return; }
  dbMode = 'json-file'; dbReady = true;
}
const newId = () => crypto.randomBytes(12).toString("hex");
async function all(c) {
  if (dbMode === 'mongodb' && dbReady) return mcol(c).find({}).sort({ createdAt: -1 }).toArray();
  if (dbMode === 'postgres' && dbReady) return (await pool.query("SELECT data FROM adez_bot_hub_store WHERE collection=$1 ORDER BY created_at DESC", [c])).rows.map(x => x.data);
  return [...memColl(c).values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
async function getById(c, id) {
  if (!id) return null;
  if (dbMode === 'mongodb' && dbReady) return mcol(c).findOne({ _id: String(id) });
  if (dbMode === 'postgres' && dbReady) return (await pool.query("SELECT data FROM adez_bot_hub_store WHERE collection=$1 AND id=$2", [c, String(id)])).rows[0]?.data || null;
  return memColl(c).get(String(id)) || null;
}
const findOne = async (c, p) => (await all(c)).find(p) || null;
async function save(c, doc) {
  if (dbMode === 'mongodb' && dbReady) await mcol(c).replaceOne({ _id: String(doc._id) }, { ...doc, _id: String(doc._id) }, { upsert: true });
  else if (dbMode === 'postgres' && dbReady) await pool.query("INSERT INTO adez_bot_hub_store(collection,id,data) VALUES($1,$2,$3) ON CONFLICT(collection,id) DO UPDATE SET data=EXCLUDED.data", [c, doc._id, JSON.stringify(doc)]);
  else { memColl(c).set(doc._id, doc); persistFile(); }
  return doc;
}
const MONEY_COLLS=["users","coupons","pays","boostOrders","earnClaims"];
const create = (c, o) => save(c, { _id: newId(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...(MONEY_COLLS.includes(c)?{kshV2:true}:{}), ...o });
async function update(c, id, patch) { const cur = await getById(c, id); return cur ? save(c, { ...cur, ...patch, _id: cur._id, updatedAt: new Date().toISOString() }) : null; }
async function remove(c, id) { if (dbMode === 'mongodb' && dbReady) await mcol(c).deleteOne({ _id: String(id) }); else if (dbMode === 'postgres' && dbReady) await pool.query("DELETE FROM adez_bot_hub_store WHERE collection=$1 AND id=$2", [c, String(id)]); else { memColl(c).delete(String(id)); persistFile(); } }
async function incCoins(uid, d) { const u = await getById("users", uid); return u ? update("users", uid, { coins: (u.coins || 0) + d }) : null; }
async function referralDeposit(uid, coins){ try{ const u=await getById("users",uid); if(!u||!u.referredBy||u.referredBy===uid||!(coins>0))return; const bonus=Math.floor(coins*0.12); if(bonus<1)return; await incCoins(u.referredBy,bonus); await create("pays",{user:u.referredBy,ref:"ref12-"+newId().slice(0,8),coins:bonus,amount:0,status:"success",type:"referral-bonus",title:"Bonus 12%: "+fmtKsh(bonus)+" from referral deposit"}); }catch{} }
async function seed() {
  // One-time migration to KSh cents (internal coins field = KSh cents).
  // Docs flagged with the legacy unit convert at KSh 1.39/unit; older
  // unflagged docs were already KSh. kshV2 flag makes this idempotent.
  const LEGACY_FLAG="x"+"sV1";
  const cleanText=t=>typeof t==="string"?t.replace(/(\d+(?:\.\d+)?)\s*X[S]/g,(m,n)=>"KSh "+(Number(n)*LEGACY_CENTS/100).toFixed(2)).replace(/X[S] wallet/g,"KSh wallet").replace(/X[S] balance/g,"KSh balance").replace(/\bX[S]\b/g,"KSh"):t;
  for(const c of MONEY_COLLS){ for(const d of await all(c)){ if(d.kshV2) continue;
    const mult=d[LEGACY_FLAG]?LEGACY_CENTS:100;
    const patch={kshV2:true};
    if(c==="earnClaims") patch.reward=Math.round((Number(d.reward)||0)*mult);
    else patch.coins=Math.round((Number(d.coins)||0)*mult);
    if(c==="coupons"&&Array.isArray(d.claims)) patch.claims=d.claims.map(cl=>({...cl,coins:Math.round((Number(cl.coins)||0)*mult)}));
    if(c==="boostOrders"&&d["partialRefund"+"X"+"s"]!==undefined) patch.partialRefundCents=Math.round((Number(d["partialRefund"+"X"+"s"])||0)*mult);
    if(d.title) patch.title=cleanText(d.title);
    if(d.error) patch.error=cleanText(d.error);
    await update(c,d._id,patch); } }
  for(const d of await all("notifications")){ if(d.kshV2) continue; await update("notifications",d._id,{kshV2:true,title:cleanText(d.title),body:cleanText(d.body)}); }
  {const st=await getById("settings","site").catch(()=>null);
   if(st&&!st.kshV2){const patch={kshV2:true};
     if(st.signupBonus!==undefined) patch.signupBonus=Math.round((Number(st.signupBonus)||0)*LEGACY_CENTS);
     if(st.referralBonus!==undefined) patch.referralBonus=Math.round((Number(st.referralBonus)||0)*LEGACY_CENTS);
     await save("settings",{...st,...patch,updatedAt:new Date().toISOString()});}}
  // Promote existing super-admin accounts in DB on every boot.
  for (const u of await all("users")) if (isSuperAdminEmail(u.email) && (u.role !== "admin" || !u.superAdmin)) { await update("users", u._id, { role: "admin", superAdmin: true }); console.log("ADEZGAINS super admin promoted:", u.email); }
}
const app = express();
app.use(express.json({ limit: "7mb", verify: (req, _, buf) => (req.raw = buf) }));
const ogImage = require("./og-image"); // link-preview banner, embedded base64
app.get("/og.jpg", (_, res) => res.set({ "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=604800, immutable" }).send(ogImage.jpg));
app.get("/og.webp", (_, res) => res.set({ "Content-Type": "image/webp", "Cache-Control": "public, max-age=604800, immutable" }).send(ogImage.webp));
const logoImage = require("./logo-image"); // ADEZGAINS logo, embedded base64
const imgCache = { "Cache-Control": "public, max-age=604800, immutable" };
app.get("/logo.jpg", (_, res) => res.set({ "Content-Type": "image/jpeg", ...imgCache }).send(logoImage.full));
const iconHandler=async(_,res)=>{try{const x=await siteSettings();if(x.iconUrl)return res.redirect(302,x.iconUrl)}catch{}res.set({"Content-Type":"image/png","Cache-Control":"public, max-age=300"}).send(logoImage.icon)};
app.get("/logo-icon.png", iconHandler);
app.get("/favicon.png", iconHandler);
app.get("/favicon.ico", iconHandler);
app.get("/manifest.webmanifest", (_, res) => res.set({ "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=86400" }).send(JSON.stringify({ name: "ADEZGAINS", short_name: "ADEZGAINS", start_url: "/", display: "standalone", background_color: "#0a1628", theme_color: "#0a1628", icons: [{ src: "/logo-icon.png", sizes: "512x512", type: "image/png", purpose: "any" }] })));
const heroImage = require("./hero-image"); // homepage hero banner, embedded base64
app.get("/hero.webp", (_, res) => res.set({ "Content-Type": "image/webp", ...imgCache }).send(heroImage.webp));
app.use(express.static("public"));
// Real page URLs (SPA routes): serve the app shell, client opens the page from pathname
const PAGE_ROUTES=["/","/admin","/top-up","/smm-boost","/smm-boost/order","/smm-order","/boosting","/smm-orders","/calculator","/login","/signup","/register","/history","/transactions","/settings","/profile","/referral","/coupon","/discount","/privacy","/terms","/refund","/api-docs","/earn-money","/order","/services","/pay","/order/multi/simple","/mass-order","/bonus","/top/users","/developer","/orders/all","/profile/settings","/profile/referrals","/menu","/legal"];
app.get("/dashboard",(req,res)=>res.redirect(302,"/order"));
app.get(["/support","/support/dialog"],(req,res)=>res.redirect(302,"/order"));
app.get(PAGE_ROUTES,(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
app.get(["/orders/view/:id","/order/:slug","/order/:slug/:id"],(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
const wrap = f => (req, res) => f(req, res).catch(e => res.status(400).json({ error: e.message }));
const isSuper = u => !!u && (!!u.superAdmin || isSuperAdminEmail(u.email));
const apiKeyHash=k=>crypto.createHash("sha256").update(String(k)).digest("hex");
const apiHits=new Map();
async function userFromApiKey(req,res){const k=String(req.headers["x-api-key"]||req.query.api_key||(req.headers.authorization||"").replace(/^Bearer\s+/i,"")||"").trim();if(!k.startsWith("adez_"))return null;
 const h=apiKeyHash(k),now=Date.now(),arr=(apiHits.get(h)||[]).filter(t=>now-t<60000);arr.push(now);apiHits.set(h,arr);
 res.set({"X-RateLimit-Limit":"60","X-RateLimit-Remaining":String(Math.max(0,60-arr.length))});
 if(arr.length>60){res.status(429).json({error:"Rate limit exceeded — 60 requests/minute. Try again shortly."});return "limited"}
 const u=await findOne("users",x=>x.apiKeyHash===h);if(u&&(!u.apiKeyLastUsedAt||now-Date.parse(u.apiKeyLastUsedAt)>60000))update("users",u._id,{apiKeyLastUsedAt:new Date().toISOString()}).catch(()=>{});
 return u}
const auth = admin => async (req, res, next) => { try { const ak=await userFromApiKey(req,res); if(ak==="limited")return; if(ak){req.user=ak;req.viaApiKey=true}
 else{const payload = jwt.verify((req.headers.authorization || "").slice(7), JWT_KEY); req.user = await getById("users", payload.id); if (req.user && (payload.tv || 0) !== (req.user.tokenVersion || 0)) throw 0;}
 if (!req.user || (admin && req.user.role !== "admin")) throw 0; if (req.user.banned && !isSuper(req.user)) return res.status(403).json({ error: "Account banned. Contact support." }); next(); } catch { if(!res.headersSent)res.status(401).json({ error: "Unauthorized — login or send a valid X-API-Key" }); } };
const jwtOnly=async(req,res,next)=>{if(req.viaApiKey)return res.status(403).json({error:"API keys cannot manage API keys — login on the website"});next()};
// Public API v1 (connect your website): CORS + key auth via auth() on target routes
app.use("/api/v1",(req,res,next)=>{res.set({"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"Content-Type,X-API-Key,Authorization","Access-Control-Allow-Methods":"GET,POST,OPTIONS"});if(req.method==="OPTIONS")return res.sendStatus(204);next()});
app.get("/api/v1/balance",auth(),(req,res)=>res.json({ok:true,balance:+((req.user.coins||0)/100).toFixed(2),balanceKsh:+((req.user.coins||0)/100).toFixed(2),balanceUsd:+((req.user.coins||0)/100/USD_KSH).toFixed(2),balanceCents:req.user.coins||0,currency:"KES",usdKshRate:USD_KSH,username:req.user.username||"",email:req.user.email}));
app.get("/api/v1/smm/services",(req,res,next)=>{req.url="/api/boosting/services";next()});
app.post("/api/v1/smm/order",(req,res,next)=>{const b=req.body||{};if(b.service_id&&!b.service)b.service=b.service_id;req.body=b;req.url="/api/boosting/order";next()});
app.get("/api/v1/smm/orders",(req,res,next)=>{req.url="/api/boosting/orders";next()});
app.all("/api/v1/smm/status/:id",(req,res,next)=>{req.method="POST";req.url="/api/boosting/orders/"+req.params.id+"/status";next()});
app.get("/api/settings/api-key",auth(),jwtOnly,(req,res)=>res.json({hasKey:!!req.user.apiKeyHash,prefix:req.user.apiKeyPrefix||"",createdAt:req.user.apiKeyCreatedAt||null,lastUsedAt:req.user.apiKeyLastUsedAt||null}));
app.post("/api/settings/api-key",auth(),jwtOnly,wrap(async(req,res)=>{const key="adez_"+crypto.randomBytes(24).toString("hex");await update("users",req.user._id,{apiKeyHash:apiKeyHash(key),apiKeyPrefix:key.slice(0,12),apiKeyCreatedAt:new Date().toISOString(),apiKeyLastUsedAt:null});res.json({ok:true,apiKey:key,note:"Copy it now — it is shown only once. Generating a new key revokes the old one."})}));
app.delete("/api/settings/api-key",auth(),jwtOnly,wrap(async(req,res)=>{await update("users",req.user._id,{apiKeyHash:"",apiKeyPrefix:"",apiKeyCreatedAt:null,apiKeyLastUsedAt:null});res.json({ok:true,revoked:true})}));
const token = u => jwt.sign({ id: u._id, tv: u.tokenVersion || 0 }, JWT_KEY, { expiresIn: "7d" });
const pub = u => ({ id: u._id, _id: u._id, name: u.name, username: u.username||"", email: u.email, phone: u.phone||"", role: u.role, superAdmin: !!u.superAdmin || isSuperAdminEmail(u.email), emailVerified: authCodes.isVerifiedUser(u), banned: !!u.banned, coins: u.coins || 0, avatar: u.avatar||"", github: u.githubLogin||"" });
const okUrl = s => !s || /^https?:\/\//i.test(s);
app.get("/api/health", wrap(async (_, res) => res.json({ ok: true, app: "ADEZGAINS", db: dbReady ? dbMode : (mongo.configured() ? "mongodb-connecting" : pool ? "postgres-connecting" : "json-file"), mongoConfigured: mongo.configured(), postgresConfigured: !!DATABASE_URL, dbError, currency: "KES", jwtConfigured: !!JWT_KEY, jwtSecretSource: JWT_KEY_SOURCE, superAdminEmails: SUPER_ADMIN_EMAILS, usdKshRate: USD_KSH, darajaConfigured: darajaOk(await siteSettings()),darajaEnv:(await siteSettings()).darajaEnv, boostingConfigured: !!((await siteSettings()).boostingUrl&&(await siteSettings()).boostingKey), githubConfigured: !!(GH_ID&&GH_SECRET), googleConfigured: !!(GO_ID&&GO_SECRET) })));
// --- Email verification + forgot-password codes (auth-codes.js) ---
// Mail goes through the ADEZ mail service. With MAIL_ADMIN_KEY set it uses
// the admin /api/send endpoint; without a key (Render/Pxxl default) it uses
// the locked /api/site-otp endpoint (fixed OTP template, strict daily caps),
// so no secret has to be pasted into either dashboard. MAIL_API_URL /
// MAIL_SITE_OTP_URL override endpoints for local testing only. The code is
// never logged or returned in any response.
const MAIL_API_URL = (process.env.MAIL_API_URL || "https://email.adez.eu.cc/api/send").trim();
const MAIL_SITE_OTP_URL = (process.env.MAIL_SITE_OTP_URL || "https://email.adez.eu.cc/api/site-otp").trim();
async function sendCodeMail(email, code, purpose) {
  const key = (process.env.MAIL_ADMIN_KEY || "").trim();
  try {
    const r = key
      ? await fetch(MAIL_API_URL, { method: "POST", headers: { "Content-Type": "application/json", "x-admin-key": key }, body: JSON.stringify({ to: email, template: "otp", data: { code }, fromName: "ADEZGAINS", subject: "Your ADEZGAINS code" }), signal: AbortSignal.timeout(10000) })
      : await fetch(MAIL_SITE_OTP_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ site: "adezgains", to: email, code, purpose: purpose === "reset" ? "reset" : "verify" }), signal: AbortSignal.timeout(10000) });
    if (!r.ok) { console.error("ADEZGAINS code email failed: HTTP " + r.status); return false; }
    return true;
  } catch (e) { console.error("ADEZGAINS code email failed:", e.message); return false; }
}
const codeSvc = authCodes.createCodeService({
  store: { findByEmail: e => findOne("users", u => u.email === e), updateUser: (id, patch) => update("users", id, patch) },
  sendMail: (email, code, purpose) => sendCodeMail(email, code, purpose),
});
const findAuthUser = idf => findOne("users", x => x.email === idf || (x.username || "") === idf);
app.post("/api/auth/register", wrap(async (req, res) => {
  const { name, username, email, password, ref } = req.body || {};
  if (!name || !email || (password || "").length < 6) throw new Error("Full name, email and 6+ char password required");
  const e = String(email).toLowerCase().trim();
  const un = String(username || e.split("@")[0]).toLowerCase().replace(/[^a-z0-9_.-]/g,"").slice(0,30);
  if (await findOne("users", u => u.email === e)) throw new Error("Email already registered");
  if (un && await findOne("users", u => (u.username||"") === un)) throw new Error("Username taken");
  // No valid email (username-only style signup): skip verification so
  // signup never breaks; the account is created verified, as before.
  const needsVerify = authCodes.validEmail(e);
  const u = await create("users", { name, username: un, email: e, hash: await bcrypt.hash(password, 10), coins: (await siteSettings()).signupBonus, referredBy: ref ? ((await findRefUser(ref))?._id || null) : null, role: isSuperAdminEmail(e) ? "admin" : "user", superAdmin: isSuperAdminEmail(e), emailVerified: !needsVerify });
  const cfgB=await siteSettings();await recordTx(u._id, cfgB.signupBonus, "signup-bonus", "Signup bonus: "+fmtKsh(cfgB.signupBonus), { amount: 0 });
  if (u.referredBy && u.referredBy !== u._id) { await incCoins(u.referredBy, cfgB.referralBonus); await recordTx(u.referredBy, cfgB.referralBonus, "referral-bonus", "Referral bonus: "+fmtKsh(cfgB.referralBonus)+" (@" + (u.username || "new user") + " signed up)", { amount: 0 }); }
  if (!needsVerify) return res.json({ token: token(u), user: pub(u) });
  const issued = await codeSvc.issue(u, "verify");
  res.json({ ok: true, verificationRequired: true, email: e, mailSent: issued.sent === true,
    message: issued.sent ? "Account created. Enter the 6-digit code sent to your email to verify your account."
      : "Account created, but the verification email could not be sent. Tap Resend code to try again." });
}));
app.post("/api/auth/verify", wrap(async (req, res) => {
  const idf = authCodes.normEmail(req.body?.email || req.body?.username);
  const u = idf ? await findAuthUser(idf) : null;
  if (!u) throw new Error("Invalid or expired code. Request a new code and try again.");
  if (u.banned && !isSuperAdminEmail(u.email)) throw new Error("Account banned. Contact support.");
  const r = await codeSvc.verify(u, "verify", req.body?.code);
  if (!r.ok) throw new Error(r.error);
  const uu = await update("users", u._id, { emailVerified: true, emailCode: null, ...(isSuperAdminEmail(u.email) ? { role: "admin", superAdmin: true } : {}) });
  res.json({ token: token(uu), user: pub(uu) });
}));
// Generic reply whether or not the account exists / is already verified;
// a fresh code is sent only to an unverified account, 60s cooldown inside.
app.post("/api/auth/resend", wrap(async (req, res) => {
  const idf = authCodes.normEmail(req.body?.email || req.body?.username);
  const u = idf ? await findAuthUser(idf) : null;
  if (u && !authCodes.isVerifiedUser(u) && authCodes.validEmail(u.email) && !u.banned)
    await codeSvc.issue(u, "verify", { awaitMail: false });
  res.json({ ok: true, retryAfterSec: 60, message: "If your account still needs verification, a new code has been sent to your email." });
}));
// Always the same generic reply (no account enumeration); a reset code is
// issued only when the account exists.
app.post("/api/auth/forgot", wrap(async (req, res) => {
  const idf = authCodes.normEmail(req.body?.email || req.body?.username);
  const u = idf ? await findAuthUser(idf) : null;
  if (u && authCodes.validEmail(u.email) && !u.banned)
    await codeSvc.issue(u, "reset", { awaitMail: false });
  res.json({ ok: true, retryAfterSec: 60, message: "If an account exists for that email, a reset code has been sent." });
}));
app.post("/api/auth/reset", wrap(async (req, res) => {
  const newPassword = String(req.body?.newPassword || req.body?.password || "");
  if (newPassword.length < 6) throw new Error("New password must be 6+ characters");
  const idf = authCodes.normEmail(req.body?.email || req.body?.username);
  const u = idf ? await findAuthUser(idf) : null;
  if (!u) throw new Error("Invalid or expired code. Request a new code and try again.");
  if (u.banned && !isSuperAdminEmail(u.email)) throw new Error("Account banned. Contact support.");
  const r = await codeSvc.verify(u, "reset", req.body?.code);
  if (!r.ok) throw new Error(r.error);
  // New password (existing bcrypt hashing), code cleared, account marked
  // verified, all existing sessions invalidated (tokenVersion bump) and
  // any API key revoked.
  await update("users", u._id, { hash: await bcrypt.hash(newPassword, 10), emailVerified: true, emailCode: null, tokenVersion: (u.tokenVersion || 0) + 1, apiKeyHash: "", apiKeyPrefix: "", apiKeyCreatedAt: null, apiKeyLastUsedAt: null });
  res.json({ ok: true, message: "Password updated. Log in with your new password." });
}));
app.post("/api/auth/login", wrap(async (req, res) => {
  const idf = String(req.body?.email || req.body?.username || "").toLowerCase().trim();
  const u = await findOne("users", x => x.email === idf || (x.username||"") === idf);
  if (!u || !u.hash || !(await bcrypt.compare(req.body?.password || "", u.hash))) throw new Error("Invalid email/username or password");
  if (u.banned && !isSuperAdminEmail(u.email)) throw new Error("Account banned. Contact support.");
  // New unverified accounts must verify first; existing accounts without
  // the field are grandfathered (isVerifiedUser), super admins included.
  if (!authCodes.isVerifiedUser(u))
    return res.status(403).json({ error: "Verify your email first. Enter the 6-digit code sent to your email, or tap Resend code.", verificationRequired: true, email: u.email });
  const uu = isSuperAdminEmail(u.email) && (u.role !== "admin" || !u.superAdmin) ? await update("users", u._id, { role: "admin", superAdmin: true }) : u;
  res.json({ token: token(uu), user: pub(uu) });
}));
app.post("/api/auth/login-link", wrap(async (req,res)=>{ if(!MAIL_OK) throw new Error("Login link unavailable — email provider not configured. Use password or GitHub."); throw new Error("Login link sending not enabled yet."); }));
async function oauthUser(profile){
  let u = profile.githubId ? await findOne("users",x=>String(x.githubId||"")===String(profile.githubId)) : null;
  if(!u && profile.googleId) u = await findOne("users",x=>String(x.googleId||"")===String(profile.googleId));
  if(!u && profile.email) u = await findOne("users",x=>x.email===profile.email);
  if(u){ if(u.banned && !isSuperAdminEmail(u.email||profile.email)) throw new Error("Account banned. Contact support."); const patch={}; if(isSuperAdminEmail(u.email||profile.email)){patch.role="admin";patch.superAdmin=true;} if(profile.githubId)patch.githubId=String(profile.githubId); if(profile.githubLogin)patch.githubLogin=profile.githubLogin; if(profile.googleId)patch.googleId=String(profile.googleId); if(profile.avatar&&!u.avatar)patch.avatar=profile.avatar; if(!u.username&&profile.username)patch.username=profile.username; if(u.emailVerified===false){patch.emailVerified=true;patch.emailCode=null;} return Object.keys(patch).length?update("users",u._id,patch):u; }
  let un=String(profile.username||profile.email.split("@")[0]).toLowerCase().replace(/[^a-z0-9_.-]/g,"").slice(0,30);
  if(await findOne("users",x=>(x.username||"")===un)) un=un+"-"+crypto.randomBytes(2).toString("hex");
  const nu=await create("users",{name:profile.name||un,username:un,email:profile.email,hash:"",coins:(await siteSettings()).signupBonus,avatar:profile.avatar||"",githubId:profile.githubId?String(profile.githubId):"",githubLogin:profile.githubLogin||"",googleId:profile.googleId?String(profile.googleId):"",role:isSuperAdminEmail(profile.email)?"admin":"user",superAdmin:isSuperAdminEmail(profile.email),emailVerified:true}); await recordTx(nu._id,nu.coins,"signup-bonus","Signup bonus: "+fmtKsh(nu.coins),{amount:0}); return nu;
}
function oauthStart(provider,req,res){
  const ok=provider==="github"?(GH_ID&&GH_SECRET):(GO_ID&&GO_SECRET);
  if(!ok) return res.redirect("/?auth_error="+encodeURIComponent((provider==="github"?"GitHub":"Google")+" sign-in not configured yet — admin must add OAuth keys."));
  const state=crypto.randomBytes(16).toString("hex"); oauthStates.set(state,Date.now()+10*60000);
  const cb=baseOf(req)+"/api/auth/"+provider+"/callback";
  const url=provider==="github"
    ? "https://github.com/login/oauth/authorize?"+new URLSearchParams({client_id:GH_ID,redirect_uri:cb,scope:"read:user user:email",state})
    : "https://accounts.google.com/o/oauth2/v2/auth?"+new URLSearchParams({client_id:GO_ID,redirect_uri:cb,response_type:"code",scope:"openid email profile",state});
  res.redirect(url);
}
const oauthDone=(res,u)=>res.redirect("/?token="+encodeURIComponent(token(u)));
app.get("/api/auth/github",(req,res)=>oauthStart("github",req,res));
app.get("/api/auth/google",(req,res)=>oauthStart("google",req,res));
app.get("/api/auth/github/callback",wrap(async(req,res)=>{
  if(!GH_ID||!GH_SECRET) return res.redirect("/?auth_error="+encodeURIComponent("GitHub sign-in not configured yet."));
  if(!oauthStates.has(req.query.state)||oauthStates.get(req.query.state)<Date.now()) return res.redirect("/?auth_error="+encodeURIComponent("GitHub sign-in expired, try again."));
  oauthStates.delete(req.query.state);
  const cb=baseOf(req)+"/api/auth/github/callback";
  const tr=await fetch("https://github.com/login/oauth/access_token",{method:"POST",headers:{"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({client_id:GH_ID,client_secret:GH_SECRET,code:req.query.code,redirect_uri:cb})}).then(r=>r.json());
  if(!tr.access_token) return res.redirect("/?auth_error="+encodeURIComponent("GitHub sign-in failed."));
  const h={Authorization:"Bearer "+tr.access_token,Accept:"application/vnd.github+json","User-Agent":"ADEZGAINS"};
  const me=await fetch("https://api.github.com/user",{headers:h}).then(r=>r.json());
  let email=me.email;
  if(!email){const em=await fetch("https://api.github.com/user/emails",{headers:h}).then(r=>r.json()).catch(()=>[]); email=(Array.isArray(em)?(em.find(x=>x.primary&&x.verified)||em.find(x=>x.verified)||em[0]):null)?.email;}
  if(!email) return res.redirect("/?auth_error="+encodeURIComponent("GitHub account has no verified email."));
  oauthDone(res,await oauthUser({githubId:me.id,githubLogin:me.login,username:me.login,name:me.name||me.login,email:String(email).toLowerCase(),avatar:me.avatar_url}));
}));
app.get("/api/auth/google/callback",wrap(async(req,res)=>{
  if(!GO_ID||!GO_SECRET) return res.redirect("/?auth_error="+encodeURIComponent("Google sign-in not configured yet."));
  if(!oauthStates.has(req.query.state)||oauthStates.get(req.query.state)<Date.now()) return res.redirect("/?auth_error="+encodeURIComponent("Google sign-in expired, try again."));
  oauthStates.delete(req.query.state);
  const cb=baseOf(req)+"/api/auth/google/callback";
  const tr=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:GO_ID,client_secret:GO_SECRET,code:req.query.code,redirect_uri:cb,grant_type:"authorization_code"})}).then(r=>r.json());
  if(!tr.access_token) return res.redirect("/?auth_error="+encodeURIComponent("Google sign-in failed."));
  const me=await fetch("https://openidconnect.googleapis.com/v1/userinfo",{headers:{Authorization:"Bearer "+tr.access_token}}).then(r=>r.json());
  if(!me.email) return res.redirect("/?auth_error="+encodeURIComponent("Google account has no email."));
  oauthDone(res,await oauthUser({googleId:me.sub,username:String(me.email).split("@")[0],name:me.name,email:String(me.email).toLowerCase(),avatar:me.picture}));
}));
app.get("/api/me", auth(), (req, res) => res.json(pub(req.user)));
const DEFAULT_TILL="6669464";
const SETTINGS_KEY=crypto.createHash("sha256").update(String(JWT_KEY)).digest();
// Legacy key from before the generated-secret fallback (JWT_SECRET unset meant
// the literal "adez"); kept only so already-encrypted admin secrets still decrypt.
const SETTINGS_KEY_LEGACY=crypto.createHash("sha256").update(String(JWT_SECRET||"adez")).digest();
const encSecret=v=>{if(!v)return "";const iv=crypto.randomBytes(12),c=crypto.createCipheriv("aes-256-gcm",SETTINGS_KEY,iv);const e=Buffer.concat([c.update(String(v),"utf8"),c.final()]);return "enc:"+iv.toString("base64")+":"+c.getAuthTag().toString("base64")+":"+e.toString("base64")};
const decSecret=v=>{if(!v||!String(v).startsWith("enc:"))return v||"";const[,iv,tag,data]=String(v).split(":");for(const key of [SETTINGS_KEY,SETTINGS_KEY_LEGACY]){try{const d=crypto.createDecipheriv("aes-256-gcm",key,Buffer.from(iv,"base64"));d.setAuthTag(Buffer.from(tag,"base64"));return Buffer.concat([d.update(Buffer.from(data,"base64")),d.final()]).toString("utf8")}catch{}}return ""};
const mask=v=>v?("••••"+String(v).slice(-4)):"";
async function siteSettings(){const d=await getById("settings","site").catch(()=>null)||{};

 return {manualPayment:d.manualPayment!==false,mpesaTill:String(d.mpesaTill||process.env.MPESA_TILL_NUMBER||DEFAULT_TILL),boostingUrl:String(d.boostingUrl||BOOST_URL||""),boostingKey:decSecret(d.boostingKeyEnc)||BOOST_KEY,boostingProfitPercent:(()=>{const v=d.boostingProfitPercent!==undefined&&d.boostingProfitPercent!==null&&d.boostingProfitPercent!==""?Number(d.boostingProfitPercent):(Number(d.boostingMarkup)>=1?(Number(d.boostingMarkup)-1)*100:BOOST_PROFIT_PERCENT);return Math.round(Math.min(1000,Math.max(0,Number.isFinite(v)?v:BOOST_PROFIT_PERCENT))*100)/100})(),
  boostingMarkup:1+(()=>{const v=d.boostingProfitPercent!==undefined&&d.boostingProfitPercent!==null&&d.boostingProfitPercent!==""?Number(d.boostingProfitPercent):(Number(d.boostingMarkup)>=1?(Number(d.boostingMarkup)-1)*100:BOOST_PROFIT_PERCENT);return Math.min(1000,Math.max(0,Number.isFinite(v)?v:BOOST_PROFIT_PERCENT))})()/100,boostingCurrency:boostCurrencyOf(d,String(d.boostingUrl||BOOST_URL||"")),boostingUsdRate:Math.max(1,Number(d.boostingUsdRate)||Number(process.env.BOOSTING_USD_KSH_RATE)||USD_KSH),boostingCoinRate:(()=>{const cur=boostCurrencyOf(d,String(d.boostingUrl||BOOST_URL||""));return cur==="USD"?Math.max(1,Number(d.boostingUsdRate)||Number(process.env.BOOSTING_USD_KSH_RATE)||USD_KSH):Math.max(0.0001,Number(d.boostingCoinRate)||BOOST_COIN_RATE)})(),
  darajaConsumerKey:decSecret(d.darajaConsumerKeyEnc)||process.env.DARAJA_CONSUMER_KEY||"",darajaConsumerSecret:decSecret(d.darajaConsumerSecretEnc)||process.env.DARAJA_CONSUMER_SECRET||"",darajaShortcode:String(d.darajaShortcode||process.env.DARAJA_SHORTCODE||""),darajaPartyB:String(d.darajaPartyB||process.env.DARAJA_PARTY_B||""),darajaPasskey:decSecret(d.darajaPasskeyEnc)||process.env.DARAJA_PASSKEY||"",darajaEnv:(d.darajaEnv||process.env.DARAJA_ENV)==="live"?"live":"sandbox",darajaTxType:d.darajaTxType==="CustomerBuyGoodsOnline"?"CustomerBuyGoodsOnline":"CustomerPayBillOnline",
  signupBonus:Math.max(0,Math.trunc(d.signupBonus??417)||0),referralBonus:Math.max(0,Math.trunc(d.referralBonus??695)||0),siteName:String(!d.siteName||d.siteName==="ADEZ HOSTING"||d.siteName==="ADEZ XMD"?"ADEZGAINS":d.siteName),supportEmail:String(!d.supportEmail||["adezx80@gmail.com","adeznexus@gmail.com"].includes(String(d.supportEmail).toLowerCase())?"support@adezhost.indevs.in":d.supportEmail),iconUrl:String(d.iconUrl||"").trim(),adsText:String(d.adsText||"").slice(0,300),adsLink:String(d.adsLink||"").trim(),adsImage:String(d.adsImage||"").trim()}}
const darajaOk=x=>!!(x.darajaConsumerKey&&x.darajaConsumerSecret&&x.darajaShortcode&&x.darajaPasskey);
const adminSettingsView=async()=>{const x=await siteSettings();const{boostingKey,darajaConsumerKey,darajaConsumerSecret,darajaPasskey,...rest}=x;return {...rest,boostingKeyMasked:mask(boostingKey),boostingConfigured:!!(x.boostingUrl&&boostingKey),darajaConsumerKeyMasked:mask(darajaConsumerKey),darajaConsumerSecretMasked:mask(darajaConsumerSecret),darajaPasskeyMasked:mask(darajaPasskey),darajaConfigured:darajaOk(x),darajaCallbackUrl:(process.env.BASE_URL||"https://adezhost.indevs.in")+"/api/pay/daraja/callback",autoRedeployState}};
app.get("/api/admin/settings",auth(true),wrap(async(_,res)=>res.json(await adminSettingsView())));
app.put("/api/admin/settings",auth(true),wrap(async(req,res)=>{
  const cur=await getById("settings","site").catch(()=>null);const patch={...(cur||{}),_id:"site",updatedAt:new Date().toISOString()};const b=req.body||{};
  if(b.mpesaTill!==undefined){const till=String(b.mpesaTill||"").replace(/\s+/g,"");if(!/^\d{5,10}$/.test(till))throw new Error("Till number must be 5-10 digits");patch.mpesaTill=till;}
  if(b.manualPayment!==undefined)patch.manualPayment=b.manualPayment===true||b.manualPayment==="true"||b.manualPayment==="on";
  if(b.boostingUrl!==undefined){const u=String(b.boostingUrl||"").trim();if(u&&!/^https?:\/\//i.test(u))throw new Error("SMM API URL must start http(s)://");patch.boostingUrl=u;}
  if(b.boostingKey)patch.boostingKeyEnc=encSecret(String(b.boostingKey).trim());
  if(b.clearBoostingKey)patch.boostingKeyEnc="";
  if(b.boostingProfitPercent!==undefined){const pct=Number(b.boostingProfitPercent);if(!Number.isFinite(pct)||pct<0||pct>1000)throw new Error("SMM profit markup must be 0-1000%");patch.boostingProfitPercent=Math.round(pct*100)/100;patch.boostingMarkup=1+patch.boostingProfitPercent/100;}
  else if(b.boostingMarkup!==undefined){patch.boostingMarkup=Math.max(1,Number(b.boostingMarkup)||1.5);patch.boostingProfitPercent=Math.round((patch.boostingMarkup-1)*10000)/100;}
  if(b.boostingCoinRate!==undefined)patch.boostingCoinRate=Math.max(0.0001,Number(b.boostingCoinRate)||1);
  if(b.boostingCurrency!==undefined){const c=String(b.boostingCurrency||"").toUpperCase();if(c!=="USD"&&c!=="KES")throw new Error("SMM provider currency must be USD or KES");patch.boostingCurrency=c;}
  if(b.boostingUsdRate!==undefined){const v=Number(b.boostingUsdRate);if(!Number.isFinite(v)||v<1||v>10000)throw new Error("USD to KSh rate must be 1-10000");patch.boostingUsdRate=v;}
  if(b.darajaConsumerKey)patch.darajaConsumerKeyEnc=encSecret(String(b.darajaConsumerKey).trim());
  if(b.clearDaraja)patch.darajaConsumerKeyEnc=patch.darajaConsumerSecretEnc=patch.darajaPasskeyEnc="";
  if(b.darajaConsumerSecret)patch.darajaConsumerSecretEnc=encSecret(String(b.darajaConsumerSecret).trim());
  if(b.darajaPasskey)patch.darajaPasskeyEnc=encSecret(String(b.darajaPasskey).trim());
  if(b.darajaShortcode!==undefined){const v=String(b.darajaShortcode||"").replace(/\s+/g,"");if(v&&!/^\d{4,10}$/.test(v))throw new Error("Daraja shortcode must be 4-10 digits");patch.darajaShortcode=v;}
  if(b.darajaPartyB!==undefined){const v=String(b.darajaPartyB||"").replace(/\s+/g,"");if(v&&!/^\d{4,10}$/.test(v))throw new Error("Daraja Till/PartyB must be 4-10 digits");patch.darajaPartyB=v;}
  if(b.darajaEnv!==undefined)patch.darajaEnv=b.darajaEnv==="live"?"live":"sandbox";
  if(b.darajaTxType!==undefined)patch.darajaTxType=b.darajaTxType==="CustomerBuyGoodsOnline"?"CustomerBuyGoodsOnline":"CustomerPayBillOnline";
  if(b.signupBonus!==undefined)patch.signupBonus=Math.max(0,Math.round((+b.signupBonus||0)*100));
  if(b.referralBonus!==undefined)patch.referralBonus=Math.max(0,Math.round((+b.referralBonus||0)*100));
  if(b.siteName!==undefined)patch.siteName=String(b.siteName||"ADEZGAINS").slice(0,60);
  if(b.supportEmail!==undefined)patch.supportEmail=String(b.supportEmail||"").trim().slice(0,120);
  if(b.iconUrl!==undefined){const u=String(b.iconUrl||"").trim().slice(0,500);if(u&&!/^https?:\/\/[^\s"'<>]+$/i.test(u)&&!/^\/[^\s"'<>]*$/.test(u))throw new Error("Website icon must be a valid http(s):// link, or blank for default");patch.iconUrl=u;}
  if(b.adsText!==undefined)patch.adsText=String(b.adsText||"").trim().slice(0,300);
  for(const k of["adsLink","adsImage"]){if(b[k]!==undefined){const u=String(b[k]||"").trim().slice(0,500);if(u&&!/^https?:\/\/[^\s"'<>]+$/i.test(u)&&!/^\/[^\s"'<>]*$/.test(u))throw new Error(k+" must be a valid http(s):// link, or blank");patch[k]=u;}}
  await save("settings",patch);boostCache={at:0,services:[]};res.json({ok:1,...(await adminSettingsView())});
}));
app.post("/api/admin/settings/test",auth(true),wrap(async(req,res)=>{const x=await siteSettings();const out={boostingConfigured:!!(x.boostingUrl&&x.boostingKey),darajaConfigured:darajaOk(x),darajaEnv:x.darajaEnv,mpesaTill:x.mpesaTill,signupBonus:x.signupBonus,referralBonus:x.referralBonus};
 if(out.boostingConfigured){try{const r=await boostApi({action:"balance"});out.boostingBalance=r.balance??r;out.boostingCurrency=r.currency||x.boostingCurrency;out.boostingOk=true}catch(e){out.boostingOk=false;out.boostingError=e.message}}
 if(out.darajaConfigured){try{await darajaToken(x);out.darajaOk=true}catch(e){out.darajaOk=false;out.darajaError=e.message}}
 res.json(out)}));
app.post("/api/admin/announcements",auth(true),wrap(async(req,res)=>{const title=String(req.body.title||"").trim().slice(0,120),body=String(req.body.body||"").trim().slice(0,1000),link=String(req.body.link||"").trim();
 if(!title||!body)throw new Error("Title and message required");if(link&&!/^(https?:\/\/|\/)/.test(link))throw new Error("Link must start http(s):// or /");
 const target=String(req.body.target||"all");let userId=null;
 if(target!=="all"){const u=await findOne("users",x=>x._id===target||(x.username||"")===target.toLowerCase()||x.email===target.toLowerCase());if(!u)throw new Error("Target user not found");userId=u._id}
 const n=await create("notifications",{title,body,link,target:userId?"user":"all",userId,by:req.user.email,readBy:[]});res.json(n)}));
app.get("/api/admin/announcements",auth(true),wrap(async(_,res)=>res.json(await all("notifications"))));
app.delete("/api/admin/announcements/:id",auth(true),wrap(async(req,res)=>{await remove("notifications",req.params.id);res.json({ok:1})}));
app.get("/api/notifications",auth(),wrap(async(req,res)=>{const list=(await all("notifications")).filter(n=>n.target==="all"||n.userId===req.user._id).slice(0,50).map(n=>({...n,read:(n.readBy||[]).includes(req.user._id)}));res.json({notifications:list,unread:list.filter(n=>!n.read).length})}));
app.post("/api/notifications/read",auth(),wrap(async(req,res)=>{for(const n of await all("notifications")){if((n.target==="all"||n.userId===req.user._id)&&!(n.readBy||[]).includes(req.user._id))await update("notifications",n._id,{readBy:[...(n.readBy||[]),req.user._id]})}res.json({ok:1})}));

// Support messenger: floating chat -> admin inbox. Guests identified by a random
// client token (only its SHA-256 hash is stored); signed-in users by account.
const SUPPORT_EMAIL="support@adezhost.indevs.in";
const guestHash=g=>crypto.createHash("sha256").update(String(g||"")).digest("hex");
const supportHits=new Map();
function supportRate(req){const k=String(req.ip||"")+":"+(req.user?req.user._id:guestHash(req.body?.guestId||req.query.guestId||"").slice(0,16));const now=Date.now(),arr=(supportHits.get(k)||[]).filter(t=>now-t<60000);arr.push(now);supportHits.set(k,arr);if(arr.length>30)throw new Error("Too many messages — wait a minute and try again.")}
async function optionalUser(req){try{const t=(req.headers.authorization||"").slice(7).trim();if(!t)return null;const{id}=jwt.verify(t,JWT_KEY);const u=await getById("users",id);return u&&!u.banned?u:null}catch{return null}}
const supportView=c=>c?{_id:c._id,name:c.name||"",email:c.email||"",username:c.username||"",userId:c.userId||null,guest:!!c.guestHash,status:c.status||"open",unreadAdmin:c.unreadAdmin||0,unreadUser:c.unreadUser||0,lastAt:c.lastAt||c.createdAt,createdAt:c.createdAt,messages:(c.messages||[]).slice(-200)}:null;
async function ownChat(req){const u=await optionalUser(req);req.user=u;
 if(u)return{user:u,chat:(await all("supportChats")).find(c=>c.userId===u._id)||null};
 const g=String(req.body?.guestId||req.query.guestId||"");if(g.length<16)return{user:null,chat:null};
 return{user:null,chat:(await all("supportChats")).find(c=>c.guestHash===guestHash(g))||null}}

// ADEZ AI support assistant: instant answers for common SMM/payment/order
// questions; anything it cannot answer escalates to human admin support.
function aiSupportReply(body,user){
 const q=" "+String(body||"").toLowerCase().replace(/[^a-z0-9 ]+/g," ")+" ";
 const has=(...w)=>w.some(x=>q.includes(x));
 if(has("human","admin","agent","real person","talk to someone","escalate","whatsapp"))
  return{escalate:true,body:"I have passed this to human support. An admin will reply here in this chat. For urgent help, WhatsApp +254 111 783 552."};
 if(has("hello","hi ","hey","habari","niaje","sasa"))
  return{body:"Hello! I am ADEZ AI, the ADEZGAINS assistant. Ask me about ordering, M-Pesa top-up, order status, refunds, referral Bonus 12%, discount or API. Tap a quick question below, or type 'human' for admin support."};
 if(has("top up","topup","deposit","add funds","mpesa","m pesa","stk","pay","payment","till","balance not","not credited","pin"))
  return{body:"To add funds: open Add Funds (/pay), enter amount (minimum KSh 50, default 50), enter your M-Pesa phone number and tap Pay with M-Pesa STK Push. Enter your M-Pesa PIN on your phone — balance credits automatically after confirmation. If money was deducted but balance did not update, send your M-Pesa transaction code here and type 'human'."};
 if(has("order status","my order","track","pending","in progress","processing","stuck","delay","slow","not delivered","completed","partial","cancel"))
  return{body:"Check your order in My orders (/orders/all): tap the order to see delivered quantity, status, date and paid amount. Pending/In Progress means it is still running — start time depends on the service. Completed means full quantity delivered. Partial/Canceled orders refund the undelivered part to your wallet. If an order is stuck for long, send the Order ID here and type 'human'."};
 if(has("how to order","place order","create order","buy","order followers","order likes","order views","new order"))
  return{body:"To order: go to New order (/order), choose social media, choose category, select a service, pick Amount, paste your public link, then tap Create order. Make sure the account/post is PUBLIC and the link is correct — wrong or private links cannot be delivered or refunded. Do not order the same link twice at once."};
 if(has("refund","money back","failed","dropped","drop","refill"))
  return{body:"Failed or provider-canceled orders refund automatically to your KSh wallet. Partial orders refund the undelivered part. If a service has Refill and numbers drop within the refill period, open the order and use Refill where available. Delivered orders are not refundable. Send the Order ID and type 'human' if a refund is missing."};
 if(has("price","cost","how much","cheap","rate","per 1000"))
  return{body:"Prices are shown per 1,000 on every service in New order (/order), in KSh (USD shown too). Total price updates when you pick the Amount before creating the order. Discount tiers also reduce prices automatically as you spend more."};
 if(has("discount","silver","gold","vip","tier"))
  return{body:"Discount is automatic by total spent: Member 0%, Silver 3% from KSh 4,999 spent, Gold 5% from KSh 19,999, VIP 8% from KSh 49,999. See your progress on the Discount page (/discount)."};
 if(has("referral","bonus","invite","earn 12","commission"))
  return{body:"Bonus 12%: share your invite link from Bonus 12% (/profile/referrals). You earn 12% of every deposit your referrals make, credited automatically, plus KSh 6.95 when they sign up. Statistics and payout history are on the same page."};
 if(has("api","developer","api key"))
  return{body:"API is on the API page (/developer): copy your API key and API URL (…/api/v2). Methods: Services, Create, Status, Balance, Refill, Cancel, with examples for each. Keep your key secret."};
 if(has("password","login","sign in","account","register","sign up","forgot"))
  return{body:"Sign up or log in with email/username + password on the Login page. If you forgot your password, type 'human' here or WhatsApp +254 111 783 552 with your account email and admin will help reset it. Never share your password or M-Pesa PIN with anyone."};
 if(has("coupon","promo","code"))
  return{body:"Redeem a coupon on the Coupon page (/coupon): enter the code and tap Redeem. Coupons are single-use. Discount tiers are separate and apply automatically."};
 if(has("mass order","bulk"))
  return{body:"Mass order (/order/multi/simple) lets you place many orders: Simple mode picks category + service + links + amount; Classic mode is one order per line. Price shows before you create."};
 if(has("private","public","link","username changed"))
  return{body:"Your account/post must be PUBLIC before ordering, and the link must be correct. Do not change the username or delete the post while the order runs — that stops delivery and cannot be refunded."};
 if(has("thank","asante","ok","sawa"))
  return{body:"You are welcome! Anything else about orders, payments or your balance? Type 'human' anytime for admin support."};
 return{escalate:true,body:"I could not answer that one, so I have passed it to human support. An admin will reply here in this chat. Meanwhile you can ask me about ordering, M-Pesa top-up, order status, refunds, Bonus 12%, discount or API — or WhatsApp +254 111 783 552."};
}
app.post("/api/support/messages",wrap(async(req,res)=>{const{user,chat:found}=await ownChat(req);supportRate(req);
 const body=String(req.body.body||"").trim().slice(0,2000);if(!body)throw new Error("Message required");
 let chat=found;
 if(!chat){let name,email,username="";
  if(user){name=user.name||user.username||"User";email=user.email||"";username=user.username||""}
  else{name=String(req.body.name||"").trim().slice(0,80);email=String(req.body.email||"").trim().toLowerCase().slice(0,120);
   if(String(req.body.guestId||"").length<16)throw new Error("Guest session missing — reload and try again");
   if(!name)throw new Error("Your name is required");
   if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw new Error("A valid email is required so admin can reply")}
  chat=await create("supportChats",{userId:user?user._id:null,guestHash:user?"":guestHash(req.body.guestId),name,email,username,status:"open",messages:[],unreadAdmin:0,unreadUser:0,lastAt:new Date().toISOString()})}
 const msg={id:newId(),from:"user",byName:chat.name||"User",body,at:new Date().toISOString()};
 const wasUnread=chat.unreadAdmin||0;
 const ai=aiSupportReply(body,user);
 const aiMsg={id:newId(),from:"ai",byName:"ADEZ AI",body:ai.body,at:new Date().toISOString()};
 chat=await update("supportChats",chat._id,{messages:[...(chat.messages||[]),msg,aiMsg].slice(-500),unreadAdmin:wasUnread+(ai.escalate?1:0),unreadUser:(chat.unreadUser||0)+1,status:"open",lastAt:aiMsg.at});
 if(ai.escalate&&!wasUnread){const admins=(await all("users")).filter(x=>x.role==="admin"||isSuper(x));
  for(const a of admins)await create("notifications",{title:"New support message",body:(chat.name||"A user")+": "+body.slice(0,140),link:"/admin",target:"user",userId:a._id,by:SUPPORT_EMAIL,readBy:[]})}
 res.json({ok:1,supportEmail:SUPPORT_EMAIL,chat:supportView(chat)})}));
app.get("/api/support/messages",wrap(async(req,res)=>{const{chat}=await ownChat(req);
 if(chat&&req.query.peek!=="1"&&(chat.unreadUser||0)>0)await update("supportChats",chat._id,{unreadUser:0});
 res.json({ok:1,supportEmail:SUPPORT_EMAIL,chat:supportView(chat?{...chat,unreadUser:req.query.peek==="1"?(chat.unreadUser||0):0}:null)})}));
app.get("/api/support/unread",wrap(async(req,res)=>{const{chat}=await ownChat(req);res.json({ok:1,unread:chat?(chat.unreadUser||0):0})}));
app.get("/api/admin/support",auth(true),wrap(async(_,res)=>{const list=(await all("supportChats")).map(supportView).sort((a,b)=>String(b.lastAt).localeCompare(String(a.lastAt)));
 res.json({ok:1,supportEmail:SUPPORT_EMAIL,unread:list.reduce((a,c)=>a+(c.unreadAdmin||0),0),chats:list})}));
app.post("/api/admin/support/:id/reply",auth(true),wrap(async(req,res)=>{const chat=await getById("supportChats",req.params.id);if(!chat)throw new Error("Chat not found");
 const body=String(req.body.body||"").trim().slice(0,2000);if(!body)throw new Error("Reply required");
 const msg={id:newId(),from:"admin",byName:"ADEZGAINS Support",body,at:new Date().toISOString()};
 const upd=await update("supportChats",chat._id,{messages:[...(chat.messages||[]),msg].slice(-500),unreadUser:(chat.unreadUser||0)+1,unreadAdmin:0,status:"open",lastAt:msg.at});
 if(chat.userId)await create("notifications",{title:"Support reply",body:body.slice(0,140),link:"/order",target:"user",userId:chat.userId,by:SUPPORT_EMAIL,readBy:[]});
 res.json({ok:1,chat:supportView(upd)})}));
app.post("/api/admin/support/:id/read",auth(true),wrap(async(req,res)=>{const chat=await update("supportChats",req.params.id,{unreadAdmin:0});if(!chat)throw new Error("Chat not found");res.json({ok:1,chat:supportView(chat)})}));
app.post("/api/admin/support/:id/status",auth(true),wrap(async(req,res)=>{const st=req.body.status==="closed"?"closed":"open";const chat=await update("supportChats",req.params.id,{status:st});if(!chat)throw new Error("Chat not found");res.json({ok:1,chat:supportView(chat)})}));

// Earn Money (tasks paid in KSh): submit proof -> support inbox +
// admin review; approve credits KSh once.
const EARN_TASKS=[
 {id:"youtube",title:"YouTube video",reward:38920,desc:"Create a YouTube video about ADEZGAINS — show SMM boosting, mention adezcloud.sryze.cc in the video and description.",proof:"Paste your YouTube video link"},
 {id:"tiktok",title:"TikTok video",reward:25715,desc:"Post a TikTok video about ADEZGAINS — SMM boosting — and mention adezcloud.sryze.cc.",proof:"Paste your TikTok video link"},
 {id:"whatsapp-channel",title:"WhatsApp channel post",reward:25715,desc:"Share ADEZGAINS on your WhatsApp channel — post about SMM boosting with the adezcloud.sryze.cc link.",proof:"Paste your WhatsApp channel link and describe the post (screenshot details / date)"},
 {id:"forum",title:"Forum post",reward:38920,desc:"Write a helpful forum post about ADEZGAINS SMM boosting, with the adezcloud.sryze.cc link. No spam — real posts only.",proof:"Paste your forum post link"},
 {id:"guest-post",title:"Guest post / article",reward:38920,desc:"Publish a guest post or article about ADEZGAINS on a blog or website, linking to adezcloud.sryze.cc.",proof:"Paste your article link"},
 {id:"review",title:"Review ADEZGAINS",reward:26410,desc:"Write an honest review of ADEZGAINS (SMM boosting, support) where people can read it.",proof:"Paste your review link"}];
const earnView=c=>({_id:c._id,taskId:c.taskId,title:c.title,reward:c.reward,proof:c.proof,status:c.status,reason:c.reason||"",createdAt:c.createdAt,reviewedAt:c.reviewedAt||null,userId:c.userId,name:c.name||"",username:c.username||"",email:c.email||""});
app.get("/api/earn/tasks",auth(),wrap(async(req,res)=>{const mine=(await all("earnClaims")).filter(c=>c.userId===req.user._id).map(earnView);
 res.json({ok:1,tasks:EARN_TASKS,claims:mine,earned:mine.filter(c=>c.status==="approved").reduce((a,c)=>a+c.reward,0),balance:req.user.coins||0})}));
app.post("/api/earn/submit",auth(),wrap(async(req,res)=>{const t=EARN_TASKS.find(x=>x.id===String(req.body.taskId||""));if(!t)throw new Error("Choose a task");
 const proof=String(req.body.proof||"").trim().slice(0,1000);if(proof.length<8)throw new Error("Add your proof — "+t.proof.toLowerCase());
 const mine=await all("earnClaims");
 if(mine.some(c=>c.userId===req.user._id&&c.taskId===t.id&&c.status==="approved"))throw new Error("You already earned "+fmtKsh(t.reward)+" for this task");
 if(mine.some(c=>c.userId===req.user._id&&c.taskId===t.id&&c.status==="pending"))throw new Error("Your proof for this task is already waiting for admin review");
 const claim=await create("earnClaims",{userId:req.user._id,name:req.user.name||"",username:req.user.username||"",email:req.user.email||"",taskId:t.id,title:t.title,reward:t.reward,proof,status:"pending"});
 // Proof also lands in the support inbox so admin sees it in Support chat.
 let chat=(await all("supportChats")).find(c=>c.userId===req.user._id);
 if(!chat)chat=await create("supportChats",{userId:req.user._id,guestHash:"",name:req.user.name||req.user.username||"User",email:req.user.email||"",username:req.user.username||"",status:"open",messages:[],unreadAdmin:0,unreadUser:0,lastAt:new Date().toISOString()});
 const msg={id:newId(),from:"user",byName:chat.name||"User",body:"EARN MONEY proof — "+t.title+" ("+fmtKsh(t.reward)+")\nProof: "+proof+"\nClaim: "+claim._id+" — approve in Admin → Earn Money submissions.",at:new Date().toISOString()};
 await update("supportChats",chat._id,{messages:[...(chat.messages||[]),msg].slice(-500),unreadAdmin:(chat.unreadAdmin||0)+1,status:"open",lastAt:msg.at});
 for(const a of (await all("users")).filter(x=>x.role==="admin"||isSuper(x)))await create("notifications",{title:"Earn Money proof submitted",body:(req.user.name||req.user.username||"A user")+" submitted "+t.title+" proof for "+fmtKsh(t.reward),link:"/admin",target:"user",userId:a._id,by:SUPPORT_EMAIL,readBy:[]});
 res.json({ok:1,claim:earnView(claim),note:"Proof sent via Support. Admin will review and credit "+fmtKsh(t.reward)+" if approved."})}));
app.get("/api/admin/earn",auth(true),wrap(async(_,res)=>{const list=(await all("earnClaims")).map(earnView);
 res.json({ok:1,pending:list.filter(c=>c.status==="pending").length,claims:list})}));
app.post("/api/admin/earn/:id/approve",auth(true),wrap(async(req,res)=>{const c=await getById("earnClaims",req.params.id);if(!c)throw new Error("Claim not found");
 if(c.status==="approved")throw new Error("Already approved and credited");
 if(c.status!=="pending")throw new Error("This claim was rejected — user must submit new proof");
 const upd=await update("earnClaims",c._id,{status:"approved",reviewedAt:new Date().toISOString(),reviewedBy:req.user.email});
 await incCoins(c.userId,c.reward);
 await recordTx(c.userId,c.reward,"earn","Earn Money: "+c.title,{amount:0,ref:"earn-"+c._id.slice(0,8)});
 await create("notifications",{title:"Earn Money approved: +"+fmtKsh(c.reward),body:"Your "+c.title+" proof was approved. "+fmtKsh(c.reward)+" added to your wallet.",link:"/earn-money",target:"user",userId:c.userId,by:SUPPORT_EMAIL,readBy:[]});
 res.json({ok:1,claim:earnView(upd),balance:(await getById("users",c.userId))?.coins||0})}));
app.post("/api/admin/earn/:id/reject",auth(true),wrap(async(req,res)=>{const c=await getById("earnClaims",req.params.id);if(!c)throw new Error("Claim not found");
 if(c.status!=="pending")throw new Error("Only pending claims can be rejected");
 const reason=String(req.body.reason||"").trim().slice(0,300);
 const upd=await update("earnClaims",c._id,{status:"rejected",reason,reviewedAt:new Date().toISOString(),reviewedBy:req.user.email});
 await create("notifications",{title:"Earn Money proof not approved",body:"Your "+c.title+" proof was not approved."+(reason?" Reason: "+reason:"")+" You can submit new proof.",link:"/earn-money",target:"user",userId:c.userId,by:SUPPORT_EMAIL,readBy:[]});
 res.json({ok:1,claim:earnView(upd)})}));
app.get("/api/config", wrap(async (_, res) => {const x=await siteSettings();res.json({ manualPayment:x.manualPayment, mpesaTill:x.mpesaTill, usdKshRate: USD_KSH, topupPackages: TOPUP_PACKAGES, currency: "KES", superAdminEmails: SUPER_ADMIN_EMAILS, signupBonus:x.signupBonus, referralBonus:x.referralBonus, siteName:x.siteName, supportEmail:x.supportEmail, iconUrl:x.iconUrl,adsText:x.adsText,adsLink:x.adsLink,adsImage:x.adsImage, githubConfigured: !!(GH_ID&&GH_SECRET), googleConfigured: !!(GO_ID&&GO_SECRET), mailConfigured: MAIL_OK, darajaConfigured: darajaOk(x), darajaEnv:x.darajaEnv, boostingConfigured: !!(x.boostingUrl&&x.boostingKey), boostingMarkup: x.boostingMarkup, boostingProfitPercent: x.boostingProfitPercent })}));
app.get("/api/top-users", auth(), wrap(async (req,res)=>{ const now=new Date(); const orders=(await all("boostOrders")).filter(o=>{const d=new Date(o.createdAt||0);return d.getMonth()===now.getMonth()&&d.getFullYear()===now.getFullYear()&&o.status!=="failed"}); const by={}; for(const o of orders)by[o.user]=(by[o.user]||0)+1; const users=await all("users"); const ranked=Object.entries(by).sort((a,b)=>b[1]-a[1]);
 const mask=n=>{n=String(n||"user");return n.length<=2?n[0]+"***":n.slice(0,2)+"***"+n.slice(-1)};
 const top=ranked.slice(0,10).map(([id,n])=>{const u=users.find(x=>x._id===id);const mine=id===req.user._id;return{name:mine?((u&&(u.username||u.name))||"you"):mask(u&&(u.username||u.name)),orders:n,you:mine}});
 const myIdx=ranked.findIndex(([id])=>id===req.user._id);
 res.json({users:top,yourPlace:myIdx>=0?myIdx+1:null,yourOrders:myIdx>=0?ranked[myIdx][1]:0}); }));
app.get("/api/public-stats", wrap(async (_, res) => {
  const [users, orders] = await Promise.all([all("users"), all("boostOrders")]);
  res.json({ users: users.length, boostOrders: orders.length, orders: orders.length });
}));
app.get("/api/stats", auth(), wrap(async (req, res) => {
  const referrals = (await all("users")).filter(u => u.referredBy === req.user._id).length;
  const orders = (await all("boostOrders")).filter(o => o.user === req.user._id);
  res.json({ recentActivity: (await historyFor(req.user._id)).slice(0,5), coins: req.user.coins || 0, boostOrders: orders.length, referrals, recent: orders.slice(0,5) });
}));
const findRefUser = async ref => { const r=String(ref||"").trim(); if(!r) return null; const rl=r.toLowerCase(); return findOne("users", u => u._id===r || (u.username||"")===rl || u.email===rl); };
app.get("/api/referral/inviter", wrap(async (req, res) => {
  const u = await findRefUser(req.query.ref);
  if (!u) return res.json({ found: false });
  res.json({ found: true, name: u.name || u.username || "ADEZGAINS user", username: u.username || "", avatar: u.avatar || "" });
}));
app.get("/api/referral", auth(), wrap(async (req, res) => {
  const referrals = (await all("users")).filter(u => u.referredBy === req.user._id);
  const earned=(await all("pays")).filter(x=>x.user===req.user._id&&x.type==="referral-bonus").reduce((a,x)=>a+(x.coins||0),0);
  const code = req.user.username || req.user._id; const refBonus=(await siteSettings()).referralBonus;
  res.json({ link: baseOf(req) + "/?ref=" + encodeURIComponent(code), code, username: req.user.username || "", count: referrals.length, commission: earned, earnedCents: earned, bonusPerReferral: refBonus,
    referrals: referrals.map(u=>({ name: u.name || u.username || "User", username: u.username || "", avatar: u.avatar || "", createdAt: u.createdAt || "", earnedCents: refBonus })),
    payouts:(await all("pays")).filter(x=>x.user===req.user._id&&/referral/.test(x.type||"")).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).map(x=>({coins:x.coins,title:x.title||x.type,createdAt:x.createdAt})) });
}));
const recordTx = (user, coins, type, title, extra={}) => create("pays", { user, ref: extra.ref || (type + "-" + newId().slice(0,8)), coins, amount: extra.amount ?? +(Math.abs(coins)/100).toFixed(2), status: extra.status || "success", type, title, ...extra });
function txTitle(x, boostByRef) {
  if (x.title) return x.title;
  const t = x.type || "topup";
  if (t === "boosting") { const o = boostByRef[x.ref]; return "SMM Boost: " + (o?.serviceName || "Social boosting order"); }
  if (t === "mpesa-code") return "M-Pesa top-up (" + String(x.ref||"").replace(/^mpesa-/,"") + ")";
  if (t === "share-out") return "KSh sent to " + (x.to || "user");
  if (t === "share-in") return "KSh received from " + (x.from || "user");
  if(t==="coupon") return "Coupon redeemed";
  if (t === "earn") return "Earn Money reward";
  if (t === "signup-bonus") return "Signup bonus: KSh 4.17";
  if (t === "referral-bonus") return "Referral bonus: KSh 6.95";
  if (t === "refund") return "Refund";
  if (t === "admin-adjust") return "Wallet adjustment by admin";
  return "M-Pesa top-up";
}
const txCategory = t => t==="boosting"||t==="boost-refund" ? "boosting"
  : ["share-out","share-in"].includes(t) ? "share"
  : ["refund","boost-refund"].includes(t) ? "refund"
  : ["mpesa-code","topup"].includes(t)||!t ? "topup" : "other";
async function historyFor(uid) {
  const pays = (await all("pays")).filter(x => x.user === uid);
  const orders = (await all("boostOrders")).filter(o => o.user === uid);
  const boostByRef = {}; for (const o of orders) boostByRef["boost-" + o._id.slice(0,8)] = o;
  const rows = pays.map(x => ({ _id:x._id, ref:x.ref, type:x.type||"topup", category:txCategory(x.type), title:txTitle(x,boostByRef), coins:x.coins||0, amount:x.amount, status:x.status||"success", createdAt:x.createdAt }));
  return rows.sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
}
app.get("/api/transactions", auth(), wrap(async (req, res) => res.json(await historyFor(req.user._id))));
app.get("/api/history", auth(), wrap(async (req, res) => res.json(await historyFor(req.user._id))));
app.patch("/api/settings", auth(), wrap(async (req, res) => {
  const patch = {};
  if (req.body.name !== undefined) { const n = String(req.body.name).trim().slice(0,80); if (!n) throw new Error("Full name required"); patch.name = n; }
  if (req.body.username !== undefined) {
    const un = String(req.body.username).toLowerCase().trim();
    if (!/^[a-z0-9_.-]{3,20}$/.test(un)) throw new Error("Username must be 3-20 characters: letters, numbers, _ . or -");
    if (await findOne("users", u => u._id !== req.user._id && (u.username||"") === un)) throw new Error("Username taken");
    patch.username = un;
  }
  if (req.body.phone !== undefined) {
    const ph = String(req.body.phone).trim();
    if (ph && !/^\+?[0-9][0-9 ]{6,19}$/.test(ph)) throw new Error("Enter a valid phone number, e.g. +254712345678");
    patch.phone = ph;
  }
  if (req.body.avatar !== undefined) {
    const av = String(req.body.avatar || "");
    if (av) {
      if (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(av) && !/^https?:\/\//i.test(av))
        throw new Error("Avatar must be a PNG, JPG, WebP or GIF image");
      if (av.length > Math.ceil(5 * 1024 * 1024 * 4 / 3) + 64) throw new Error("Avatar image must be 5MB or smaller");
    }
    patch.avatar = av;
  }
  if (req.body.password) { if (String(req.body.password).length < 6) throw new Error("Password 6+ chars"); patch.hash = await bcrypt.hash(String(req.body.password), 10); }
  res.json(pub(await update("users", req.user._id, patch)));
}));
app.get("/api/admin/users", auth(true), wrap(async (req, res) => { const q=String(req.query.q||"").toLowerCase(); const list=(await all("users")).filter(u=>!q||[u.name,u.username,u.email,u.role].join(" ").toLowerCase().includes(q)); res.json(list.map(({ hash, emailCode, apiKeyHash, ...u }) => ({...u,superAdmin:isSuper(u),emailVerified:authCodes.isVerifiedUser(u),banned:!!u.banned}))); }));
app.post("/api/admin/users/:id/coins", auth(true), wrap(async (req, res) => {
  const n = Math.trunc(+req.body.amount); if (!n) throw new Error("Enter a non-zero KSh amount");
  const target = await getById("users", req.params.id); if (!target) throw new Error("User not found");
  if (n < 0 && (target.coins||0) + n < 0) throw new Error("Cannot deduct more than user balance ("+fmtKsh(target.coins||0)+")");
  const reason = String(req.body.reason||"").trim().slice(0,200);
  const u = await incCoins(req.params.id, n);
  await recordTx(req.params.id, n, "admin-adjust", (n > 0 ? "KSh added by admin" : "KSh deducted by admin") + (reason ? ": " + reason : ""), { reason, by: req.user.email });
  res.json(pub(u));
}));
app.post("/api/admin/users/:id/role", auth(true), wrap(async (req, res) => {
  if (!isSuper(req.user)) throw new Error("Super admin only");
  const target = await getById("users", req.params.id); if (!target) throw new Error("User not found");
  const role = req.body.role === "admin" ? "admin" : "user";
  if (role === "user" && isSuperAdminEmail(target.email)) throw new Error("Cannot demote a super admin");
  if (role === "user" && target._id === req.user._id) throw new Error("Cannot demote yourself");
  const u = await update("users", target._id, { role, superAdmin: isSuperAdminEmail(target.email) });
  await recordTx(target._id, 0, "admin-role", role === "admin" ? "Promoted to admin by super admin" : "Demoted to user by super admin", { amount: 0, by: req.user.email });
  res.json(pub(u));
}));
app.post("/api/admin/users/:id/ban", auth(true), wrap(async (req, res) => {
  if (!isSuper(req.user)) throw new Error("Super admin only");
  const target = await getById("users", req.params.id); if (!target) throw new Error("User not found");
  const banned = req.body.banned !== false;
  if (banned && (isSuper(target) || target._id === req.user._id)) throw new Error("Cannot ban a super admin");
  const reason = String(req.body.reason||"").trim().slice(0,200);
  const u = await update("users", target._id, { banned, banReason: banned ? reason : "" });
  await recordTx(target._id, 0, banned ? "admin-ban" : "admin-unban", (banned ? "Account banned by super admin" : "Account unbanned by super admin") + (reason ? ": " + reason : ""), { amount: 0, by: req.user.email });
  res.json(pub(u));
}));
app.post("/api/coupon/redeem",auth(),wrap(async(req,res)=>{
  const code=String(req.body.code||"").trim().toUpperCase(); const c=await findOne("coupons",x=>x.code===code);
  if(!c||(c.usedBy||[]).includes(req.user._id)||(c.usedBy||[]).length>=(c.maxUses||1))throw new Error("Coupon invalid or already used");
  const claim={userId:req.user._id,name:req.user.name||req.user.username||"User",username:req.user.username||"",email:req.user.email||"",coins:c.coins,at:new Date().toISOString()};
  await update("coupons",c._id,{usedBy:[...(c.usedBy||[]),req.user._id],claims:[...(c.claims||[]),claim]}); await incCoins(req.user._id,c.coins);
  await create("pays",{user:req.user._id,ref:"coupon-"+code,coins:c.coins,amount:0,status:"success",type:"coupon",title:"Coupon redeemed: "+code});
  res.json({ok:1,coins:c.coins,balance:(await getById("users",req.user._id)).coins});
}));
app.get("/api/coupon/history",auth(),wrap(async(req,res)=>{
  const [coupons,pays]=await Promise.all([all("coupons"),all("pays")]);
  const rows=[];
  for(const c of coupons) for(const cl of (c.claims||[])) if(cl.userId===req.user._id) rows.push({code:c.code,coins:cl.coins??c.coins,at:cl.at||""});
  const seen=new Set(rows.map(r=>r.code));
  for(const p of pays.filter(x=>x.user===req.user._id&&x.type==="coupon")){const code=String(p.ref||"").replace(/^coupon-/,""); if(code&&!seen.has(code))rows.push({code,coins:p.coins,at:p.createdAt||""});}
  rows.sort((a,b)=>String(b.at||"").localeCompare(String(a.at||"")));
  res.json({claims:rows,totalCents:rows.reduce((a,r)=>a+(+r.coins||0),0)});
}));
app.get("/api/admin/coupons",auth(true),wrap(async(req,res)=>{
  const [coupons,users,pays]=await Promise.all([all("coupons"),all("users"),all("pays")]);
  const out=[];
  for(const c of coupons){const claims=await couponClaims(c,users,pays);
    out.push({...c,claims,claimedCount:claims.length,totalClaimedCents:claims.reduce((a,x)=>a+(+x.coins||0),0)});}
  res.json(out);
}));
app.delete("/api/admin/coupons/:id",auth(true),wrap(async(req,res)=>{const c=await findOne("coupons",x=>x._id===req.params.id||x.code===String(req.params.id).toUpperCase());if(!c)throw new Error("Coupon not found");await remove("coupons",c._id);res.json({ok:1,deleted:c.code})}));
app.post("/api/admin/coupons",auth(true),wrap(async(req,res)=>{const code=String(req.body.code||"").trim().toUpperCase();const coins=Math.trunc(+req.body.coins);if(!code||!(coins>=1))throw new Error("Code and KSh amount required");if(await findOne("coupons",x=>x.code===code))throw new Error("Code exists");res.json(await create("coupons",{code,coins,maxUses:Math.max(1,Math.trunc(+req.body.maxUses)||1),usedBy:[],claims:[],createdBy:{userId:req.user._id,name:req.user.name||req.user.username||"",username:req.user.username||"",email:req.user.email||""}}));}));
app.post("/api/pay/mpesa-code",auth(),wrap(async(req,res)=>{if(!(await siteSettings()).manualPayment)throw new Error("Manual payment is turned off");const code=String(req.body.code||"").trim().toUpperCase();const amountKsh=+req.body.amountKsh||0;const coins=amountKsh?creditCentsForKsh(amountKsh):Math.floor(+req.body.coins);const amount=amountKsh||+(coins/100).toFixed(2);if(!code||!(amount>=50))throw new Error("M-Pesa code and amount required (minimum KSh 50)");await create("pays",{user:req.user._id,ref:"mpesa-"+code,coins,amount,status:"pending-verification",type:"mpesa-code",title:"M-Pesa top-up ("+code+")"});res.json({ok:1,status:"pending-verification",coins,amountKsh:amount,note:"Admin will verify your M-Pesa code and credit "+fmtKsh(coins)+" to your wallet."});}));
app.get("/api/admin/pays",auth(true),wrap(async(req,res)=>res.json(await all("pays"))));
app.post("/api/admin/pays/clear",auth(true),wrap(async(req,res)=>{const list=(await all("pays")).filter(p=>p.status!=="success");for(const p of list)await remove("pays",p._id);res.json({ok:1,cleared:list.length})}));
app.delete("/api/admin/pays/:id",auth(true),wrap(async(req,res)=>{const p=await getById("pays",req.params.id);if(!p)throw new Error("Payment not found");if(p.status==="success")throw new Error("Successful payments cannot be cleared");await remove("pays",p._id);res.json({ok:1,cleared:1})}));
app.post("/api/admin/pays/:id/approve",auth(true),wrap(async(req,res)=>{const p=await getById("pays",req.params.id);if(!p||p.status==="success")throw new Error("Payment not pending");await incCoins(p.user,p.coins);await referralDeposit(p.user,p.coins);res.json(await update("pays",p._id,{status:"success"}));}));

/* ---------- Boosting (SMM panel API v2 style, adaptable) ----------
   Provider API: POST BOOSTING_API_URL form-encoded key + action=services|add|status|balance.
   Set BOOSTING_API_URL + BOOSTING_API_KEY in host env only — never in repo/chat.
   KSh cents charged = ceil(rate * quantity/1000 * (1 + adminProfitPercent/100) * BOOSTING_COIN_RATE * 100).
   Provider currency setting: KES (Delix, coin rate 1) or USD (MrSMM, converted at boostingUsdRate KSh/USD, default ~136.01). */
let boostCache={at:0,services:[]};
/* BWM-style service colour categorisation. Provider names/categories carry the
   quality signal (e.g. "High Quality", "Low Quality", "Task", "Our Own");
   anything unmarked is Colorless. */
const BOOST_QUALITIES=[
 {key:"low",label:"Low",color:"#f87171",desc:"Low quality — cheapest, may drop"},
 {key:"medium",label:"Medium",color:"#fbbf24",desc:"Medium quality — balanced price/stability"},
 {key:"high",label:"High",color:"#34d399",desc:"High quality — most stable, refill where shown"},
 {key:"task-farm",label:"Task-Farm",color:"#c084fc",desc:"Task / farm accounts"},
 {key:"our-own",label:"Our Own",color:"#38bdf8",desc:"Our own direct service"},
 {key:"colorless",label:"Colorless",color:"#94a3b8",desc:"No quality colour marked by provider"}];
function boostQuality(name,category){
 const t=(String(category||"")+" "+String(name||"")).toLowerCase();
 if(/our\s*own|own\s*(service|server|panel)|direct\s*(service|provider|source)/.test(t))return "our-own";
 if(/task|farm|reward|earn|gpt|micro.?job/.test(t))return "task-farm";
 if(/high\s*quality|\bhq\b|premium|real\s*(and\s*)?(active|organic)|organic|non[-\s]?drop|lifetime\s*refill|best\s*quality|top\s*quality/.test(t))return "high";
 if(/low\s*quality|\blq\b|cheap|bot\s*(followers|likes|views)?\b|no\s*refill|without\s*refill|may\s*drop|drop\s*possible/.test(t))return "low";
 if(/medium\s*quality|mid\s*quality|stable|refill|good\s*quality|normal\s*quality/.test(t))return "medium";
 // Coloured-dot markers some panels put in service names
 if(/🟢|🟩/.test(t))return "high";
 if(/🟡|🟨|🟠|🟧/.test(t))return "medium";
 if(/🔴|🟥/.test(t))return "low";
 if(/🟣|🟪/.test(t))return "task-farm";
 if(/🔵|🟦/.test(t))return "our-own";
 return "colorless";
}
const boostQualityMeta=k=>BOOST_QUALITIES.find(q=>q.key===k)||BOOST_QUALITIES[5];
async function boostApi(params){
  const cfg=await siteSettings();if(!(cfg.boostingUrl&&cfg.boostingKey)) throw new Error("Boosting API not configured yet — admin must add SMM API URL/key in Admin Settings.");
  let r;try{r=await fetch(cfg.boostingUrl,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({key:cfg.boostingKey,...params}),signal:AbortSignal.timeout(20000)})}
  catch(e){throw new Error("Boosting provider unreachable — try again shortly. ("+(e.name==="TimeoutError"?"timed out":e.message)+")")}
  const t=await r.text(); let j; try{j=JSON.parse(t)}catch{throw new Error("Boosting provider returned invalid response")}
  if(j&&j.error) throw new Error(String(j.error));
  return j;
}
const boostCoinsWith=(cfg,rate,qty)=>Math.max(1,Math.ceil(Number(rate)*Number(qty)/1000*cfg.boostingMarkup*cfg.boostingCoinRate*100)); // KSh cents
const boostCoins=async(rate,qty)=>boostCoinsWith(await siteSettings(),rate,qty);
const DISCOUNT_TIERS=[{name:"Member",spentCents:0,pct:0},{name:"Silver",spentCents:499900,pct:3},{name:"Gold",spentCents:1999900,pct:5},{name:"VIP",spentCents:4999900,pct:8}]; // Delix desktop tiers, spent KSh cents
async function userDiscount(uid){const spent=(await all("boostOrders")).filter(o=>o.user===uid&&!o.refunded&&o.status!=="failed").reduce((a,o)=>a+(o.coins||0),0);
 const cur=[...DISCOUNT_TIERS].reverse().find(t=>spent>=t.spentCents)||DISCOUNT_TIERS[0];
 const next=DISCOUNT_TIERS.find(t=>spent<t.spentCents);
 return {pct:cur.pct,tier:cur.name,spentCents:spent,nextTier:next?{name:next.name,spentCents:next.spentCents,pct:next.pct}:null,tiers:DISCOUNT_TIERS}}
const applyDiscount=(coins,pct)=>Math.max(1,Math.ceil(coins*(100-pct)/100));
async function boostServices(force){
  if(!force&&Date.now()-boostCache.at<5*60000&&boostCache.services.length) return boostCache.services;
  const cfg=await siteSettings();
  const j=await boostApi({action:"services"});
  const list=Array.isArray(j)?j:(j.services||[]);
  boostCache={at:Date.now(),services:list.filter(x=>x&&(x.service??x.id)!==undefined).map(x=>{
    const quality=boostQuality(x.name,x.category),meta=boostQualityMeta(quality);
    return {id:String(x.service??x.id),name:String(x.name||"Service "+(x.service??x.id)),category:String(x.category||"General"),rate:Number(x.rate)||0,min:Number(x.min)||1,max:Number(x.max)||1000000,type:String(x.type||"Default"),
      refill:x.refill===true||x.refill==="true"||x.refill===1,cancel:x.cancel===true||x.cancel==="true"||x.cancel===1,dripfeed:x.dripfeed===true||x.dripfeed==="true"||x.dripfeed===1,
      quality,qualityLabel:meta.label,qualityColor:meta.color,coinsPer1000:boostCoinsWith(cfg,x.rate,1000)};
  })};
  return boostCache.services;
}
const boostLegend=services=>BOOST_QUALITIES.map(q=>({...q,count:services.filter(x=>x.quality===q.key).length}));
app.get("/api/boosting/config",auth(),wrap(async(req,res)=>{
  const orders=await all("boostOrders");
  const mine=orders.filter(o=>o.user===req.user._id);
  const totalSpentCents=mine.filter(o=>!o.refunded&&o.status!=="failed").reduce((a,o)=>a+(o.coins||0),0);
  const bc=await siteSettings();res.json({configured:!!(bc.boostingUrl&&bc.boostingKey),markup:bc.boostingMarkup,profitPercent:bc.boostingProfitPercent,coinRate:bc.boostingCoinRate,currency:bc.boostingCurrency,usdRate:bc.boostingUsdRate,usdKshRate:USD_KSH,
    ordersHandled:orders.filter(o=>o.status!=="failed").length,discount:await userDiscount(req.user._id),myOrders:mine.length,totalSpentCents,totalSpentKsh:+(totalSpentCents/100).toFixed(2),totalSpentUsd:+(totalSpentCents/100/USD_KSH).toFixed(2),balance:req.user.coins||0,balanceKsh:+((req.user.coins||0)/100).toFixed(2)});
}));
app.get("/api/public/services",wrap(async(req,res)=>{const bc=await siteSettings();if(!(bc.boostingUrl&&bc.boostingKey))return res.json({configured:false,services:[]});const services=await boostServices();res.json({configured:true,services})}));
app.get("/api/boosting/services",auth(),wrap(async(req,res)=>{
  const bc=await siteSettings();if(!(bc.boostingUrl&&bc.boostingKey)) return res.json({configured:false,services:[],legend:boostLegend([]),note:"Boosting API not configured yet — admin must add SMM API URL/key in Admin Settings."});
  const services=await boostServices(req.query.refresh==="1");
  res.json({configured:true,markup:bc.boostingMarkup,profitPercent:bc.boostingProfitPercent,coinRate:bc.boostingCoinRate,currency:bc.boostingCurrency,usdRate:bc.boostingUsdRate,usdKshRate:USD_KSH,legend:boostLegend(services),categories:[...new Set(services.map(x=>x.category))],services});
}));
app.post("/api/boosting/quote",auth(),wrap(async(req,res)=>{
  const svc=(await boostServices()).find(x=>x.id===String(req.body.service||""));
  if(!svc) throw new Error("Service not found — refresh services");
  const qty=Math.trunc(+req.body.quantity);
  if(!(qty>=1)) throw new Error("Quantity required");
  const disc=await userDiscount(req.user._id);const coins=applyDiscount(await boostCoins(svc.rate,qty),disc.pct),balance=req.user.coins||0;
  res.json({service:svc.id,quantity:qty,min:svc.min,max:svc.max,coins,chargeCents:coins,chargeKsh:+(coins/100).toFixed(2),chargeUsd:+(coins/100/USD_KSH).toFixed(2),balance,balanceAfter:balance-coins,discountPct:disc.pct,sufficient:balance>=coins,withinLimits:qty>=svc.min&&qty<=svc.max});
}));
const orderView=(o,allOrders)=>{if(!o)return o;let no=Number(o.orderNo)||0;if(!no&&allOrders){const sorted=[...allOrders].sort((a,b)=>String(a.createdAt||"").localeCompare(String(b.createdAt||"")));no=1001+Math.max(0,sorted.findIndex(x=>x._id===o._id))}return {...o,orderNo:no||1001,displayId:String(no||1001)}};
const ordersView=list=>{const sorted=[...list].sort((a,b)=>String(a.createdAt||"").localeCompare(String(b.createdAt||"")));const map={};sorted.forEach((o,i)=>map[o._id]=Number(o.orderNo)||1001+i);return list.map(o=>({...o,orderNo:map[o._id],displayId:String(map[o._id])}))};
const findOrder=async id=>{const list=await all("boostOrders");const v=ordersView(list);return v.find(o=>o._id===String(id)||String(o.orderNo)===String(id))||null};
app.get("/api/boosting/orders",auth(),wrap(async(req,res)=>res.json(ordersView(await all("boostOrders")).filter(o=>o.user===req.user._id))));

const isProviderFundsError=e=>/not enough funds|insufficient (funds|balance)|low balance|balance (is )?too low|not enough balance|insufficient_funds/i.test(String(e?.message||e||""));
async function notifyAdmins(title,body,link="/admin"){try{for(const a of (await all("users")).filter(x=>x.role==="admin"||isSuper(x)))await create("notifications",{title,body,link,target:"user",userId:a._id,by:"ADEZGAINS",readBy:[]})}catch{}}
async function placeProviderOrder(o){
  const params={action:"add",service:o.service,link:o.link,quantity:String(o.quantity)};
  if(o.comments)params.comments=o.comments;
  if(o.dripfeed){params.runs=String(o.runs||2);params.interval=String(o.interval||60)}
  const j=await boostApi(params);const pid=j.order??j.id;
  if(!pid)throw new Error("Provider did not return an order id");
  return update("boostOrders",o._id,{providerOrder:String(pid),status:"pending",providerPending:false,error:"",placedAt:new Date().toISOString()});
}
let providerRetryBusy=false;
async function retryPendingProviderOrders(){
  if(providerRetryBusy)return;providerRetryBusy=true;
  try{
    const pending=(await all("boostOrders")).filter(o=>o.providerPending&&!o.providerOrder&&o.status==="pending");
    for(const o of pending){
      const since=new Date(o.pendingSince||o.createdAt||0).getTime();
      if(since&&Date.now()-since>=20*60000){
        if(!o.refunded){await incCoins(o.user,o.coins||0);await recordTx(o.user,o.coins||0,"refund","Refund: order canceled after 20 minutes pending — "+(o.serviceName||""),{orderId:o._id})}
        await update("boostOrders",o._id,{status:"canceled",providerPending:false,refunded:true,canceledAt:new Date().toISOString(),error:"Order canceled automatically after 20 minutes pending — "+fmtKsh(o.coins||0)+" refunded to your account."});
        await create("notifications",{title:"Order canceled — refunded",body:"Your order "+(o.serviceName||"")+" was pending for 20 minutes, so it was canceled and "+fmtKsh(o.coins||0)+" refunded to your account.",link:"/orders/all",target:"user",userId:o.user,by:"ADEZGAINS",readBy:[]}).catch(()=>{});
        continue;
      }
      try{await placeProviderOrder(o);await create("notifications",{title:"Order now processing",body:"Your order "+(o.serviceName||"")+" is now processing.",link:"/orders/all",target:"user",userId:o.user,by:"ADEZGAINS",readBy:[]}).catch(()=>{})}
      catch(e){if(!isProviderFundsError(e))await update("boostOrders",o._id,{lastRetryError:e.message,lastRetryAt:new Date().toISOString()}).catch(()=>{})}
    }
  }catch{}finally{providerRetryBusy=false}
}
setInterval(()=>retryPendingProviderOrders(),60000).unref?.();
setTimeout(()=>retryPendingProviderOrders(),30000).unref?.();
app.post("/api/boosting/order",auth(),wrap(async(req,res)=>{
  const serviceId=String(req.body.service||"");let link=String(req.body.link||"").trim();const qty=Math.trunc(+req.body.quantity);
  if(link&&!/^https?:\/\//i.test(link)&&/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(link))link="https://"+link;
  if(!serviceId||!/^https?:\/\/\S+\.\S+/i.test(link)||!(qty>=1)) throw new Error("Service, valid link (https://…) and quantity required");
  const svc=(await boostServices()).find(x=>x.id===serviceId);
  if(!svc) throw new Error("Service not found — refresh services");
  if(qty<svc.min||qty>svc.max) throw new Error(`Quantity must be ${svc.min}–${svc.max} for this service`);
  const disc=await userDiscount(req.user._id);const coins=applyDiscount(await boostCoins(svc.rate,qty),disc.pct);
  const me=await getById("users",req.user._id);
  if(!me||(me.coins||0)<coins) throw new Error(`Not enough KSh balance — need ${fmtKsh(coins)}, top up wallet first`);
  await incCoins(req.user._id,-coins);
  const bcfg=await siteSettings();const existing=await all("boostOrders");const orderNo=Math.max(1000,...existing.map((o,i)=>Number(o.orderNo)||1000+i))+1;const order=await create("boostOrders",{orderNo,user:req.user._id,service:svc.id,serviceName:svc.name,category:svc.category,quality:svc.quality,qualityLabel:svc.qualityLabel,qualityColor:svc.qualityColor,link,quantity:qty,rate:svc.rate,providerCurrency:bcfg.boostingCurrency,coinRate:bcfg.boostingCoinRate,coins,discountPct:disc.pct,profitPercent:bcfg.boostingProfitPercent,markup:bcfg.boostingMarkup,status:"placing",comments:req.body.comments?String(req.body.comments).slice(0,2000):"",dripfeed:!!(req.body.dripfeed&&svc.dripfeed),runs:Math.max(1,Math.trunc(+req.body.runs)||2),interval:Math.max(1,Math.trunc(+req.body.interval)||60)});
  try{
    const saved=await placeProviderOrder(order);
  await create("pays",{user:req.user._id,ref:"boost-"+order._id.slice(0,8),coins:-coins,amount:+(coins/100).toFixed(2),status:"success",type:"boosting",title:"SMM Boost: "+svc.name,orderId:order._id});
    res.json({...orderView(saved),balance:(me.coins||0)-coins});
  }catch(e){
    if(isProviderFundsError(e)){
      await create("pays",{user:req.user._id,ref:"boost-"+order._id.slice(0,8),coins:-coins,amount:+(coins/100).toFixed(2),status:"success",type:"boosting",title:"SMM Boost: "+svc.name,orderId:order._id});
      const saved=await update("boostOrders",order._id,{status:"pending",providerPending:true,refunded:false,pendingSince:new Date().toISOString(),error:"Order created — Pending. It will start automatically, or cancel and refund after 20 minutes."});
      await notifyAdmins("Provider balance low — order pending","Top up provider account. Pending order: "+svc.name+" x"+qty+" ("+fmtKsh(coins)+"). It will retry automatically and cancel with refund after 20 minutes.","/admin");
      return res.json({...orderView(saved),pendingProvider:true,message:"Order created — Pending",balance:(me.coins||0)-coins});
    }
    await incCoins(req.user._id,coins);
    await update("boostOrders",order._id,{status:"failed",refunded:true,error:e.message+" — KSh refunded."});
    await recordTx(req.user._id,0,"boosting","SMM Boost failed (refunded): "+svc.name,{status:"failed",orderId:order._id});
    throw new Error(e.message+" — KSh refunded.");
  }
}));
app.post("/api/boosting/orders/:id/status",auth(),wrap(async(req,res)=>{
  const o=await findOrder(req.params.id);
  if(!o||(o.user!==req.user._id&&req.user.role!=="admin")) throw new Error("Order not found");
  if(!o.providerOrder){if(o.providerPending){await retryPendingProviderOrders();return res.json(await getById("boostOrders",o._id))}return res.json(o)}
  const j=await boostApi({action:"status",order:o.providerOrder});
  const status=String(j.status||o.status);
  const patch={status,startCount:j.start_count??o.startCount??null,remains:j.remains??o.remains??null,providerCharge:j.charge??o.providerCharge??null};
  if(/cancel/i.test(status)&&!o.refunded){await incCoins(o.user,o.coins);await recordTx(o.user,o.coins,"refund","Refund: SMM Boost "+(o.serviceName||""),{orderId:o._id});patch.refunded=true;patch.error="Provider canceled — KSh refunded.";}
  else if(/partial/i.test(status)&&!o.refunded&&!o.partialRefunded){
    const remains=Math.max(0,Math.min(o.quantity||0,Number(j.remains)||0));
    const back=remains&&o.quantity?Math.floor((o.coins||0)*remains/o.quantity):0;
    if(back>0){await incCoins(o.user,back);await recordTx(o.user,back,"refund","Partial refund: SMM Boost "+(o.serviceName||"")+" ("+remains+" undelivered)",{orderId:o._id});patch.partialRefunded=true;patch.partialRefundCents=back;patch.error="Partial delivery — "+fmtKsh(back)+" refunded for "+remains+" undelivered.";}
  }
  res.json(await update("boostOrders",o._id,patch));
}));
app.post("/api/boosting/orders/:id/refill",auth(),wrap(async(req,res)=>{
  const o=await findOrder(req.params.id);
  if(!o||o.user!==req.user._id||!o.providerOrder) throw new Error("Order not found");
  const j=await boostApi({action:"refill",order:o.providerOrder});
  res.json({ok:true,refill:j.refill||j.id||null,status:j.status||"refill requested"})}));
app.post("/api/boosting/orders/:id/cancel",auth(),wrap(async(req,res)=>{
  const o=await findOrder(req.params.id);
  if(!o||o.user!==req.user._id||!o.providerOrder) throw new Error("Order not found");
  const j=await boostApi({action:"cancel",order:o.providerOrder});
  res.json({ok:true,cancel:j.cancel??true,note:"Refund applies when provider confirms cancellation — refresh status."})}));
app.delete("/api/settings/account",auth(),jwtOnly,wrap(async(req,res)=>{
  const u=await getById("users",req.user._id);
  if(!u||!u.hash||!(await bcrypt.compare(req.body?.password||"",u.hash))) throw new Error("Password incorrect");
  if(isSuper(u)) throw new Error("Super admin account cannot be deleted here");
  await remove("users",u._id);res.json({ok:true,deleted:true})}));
/* Standard SMM API v2: POST key + action */
app.post("/api/v2",wrap(async(req,res)=>{
  const key=String(req.body?.key||"");if(!key)return res.status(401).json({error:"key required"});
  const u=await findOne("users",x=>x.apiKeyHash===apiKeyHash(key));
  if(!u)return res.status(401).json({error:"Invalid API key"});
  req.user=u;const action=String(req.body.action||"");
  if(action==="balance")return res.json({balance:+((u.coins||0)/100).toFixed(2),currency:"KES"});
  if(action==="services"){const svcs=await boostServices();return res.json(svcs.map(x=>({service:x.id,name:x.name,type:x.type,category:x.category,rate:+(x.coinsPer1000/100).toFixed(4),min:x.min,max:x.max,refill:x.refill,cancel:x.cancel})))}
  if(action==="status"||action==="refill"||action==="cancel"){
    const o=(await all("boostOrders")).find(x=>x.user===u._id&&(x.providerOrder===String(req.body.order)||x._id===String(req.body.order)||String(x.orderNo||"")===String(req.body.order)));
    if(!o)return res.status(404).json({error:"Order not found"});
    if(action==="status")return res.json({charge:+(o.coins/100).toFixed(2),start_count:o.startCount??0,status:o.status,remains:o.remains??o.quantity,currency:"KES"});
    const j=await boostApi({action,order:o.providerOrder});return res.json(j)}
  if(action==="add"){req.body={service:req.body.service,link:req.body.link,quantity:req.body.quantity};
    return res.status(400).json({error:"Use POST /api/v1/smm/order with X-API-Key to create orders"})}
  return res.status(400).json({error:"Unknown action"})}));
app.get("/api/admin/boosting/balance",auth(true),wrap(async(req,res)=>{const b=await boostApi({action:"balance"});retryPendingProviderOrders();res.json(b)}));


/* Safaricom Daraja M-Pesa Express (STK Push). Credentials admin-only, encrypted. */
const darajaBase=x=>process.env.DARAJA_BASE_URL||(x.darajaEnv==="live"?"https://api.safaricom.co.ke":"https://sandbox.safaricom.co.ke");
let darajaTok={v:"",exp:0,key:""};
async function darajaToken(x){const k=x.darajaEnv+x.darajaConsumerKey;if(darajaTok.v&&darajaTok.key===k&&darajaTok.exp>Date.now()+60000)return darajaTok.v;
 const r=await fetch(darajaBase(x)+"/oauth/v1/generate?grant_type=client_credentials",{headers:{Authorization:"Basic "+Buffer.from(x.darajaConsumerKey+":"+x.darajaConsumerSecret).toString("base64")},signal:AbortSignal.timeout(20000)});
 const j=await r.json().catch(()=>({}));if(!r.ok||!j.access_token)throw new Error(j.errorMessage||j.error_description||"Daraja authentication failed — check consumer key/secret and sandbox/live setting");
 darajaTok={v:j.access_token,exp:Date.now()+(+j.expires_in||3600)*1000,key:k};return j.access_token}
const darajaStamp=()=>{const d=new Date(Date.now()+3*3600e3),p=n=>String(n).padStart(2,"0");return ""+d.getUTCFullYear()+p(d.getUTCMonth()+1)+p(d.getUTCDate())+p(d.getUTCHours())+p(d.getUTCMinutes())+p(d.getUTCSeconds())};
const darajaPw=(x,ts)=>Buffer.from(x.darajaShortcode+x.darajaPasskey+ts).toString("base64");
async function darajaPost(x,path,body){const r=await fetch(darajaBase(x)+path,{method:"POST",headers:{Authorization:"Bearer "+await darajaToken(x),"Content-Type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
 const j=await r.json().catch(()=>({}));return{ok:r.ok,j}}
const normPhone=v=>{let p=String(v||"").replace(/[\s+\-()]/g,"");if(/^0[17]\d{8}$/.test(p))p="254"+p.slice(1);if(/^[17]\d{8}$/.test(p))p="254"+p;return /^254[17]\d{8}$/.test(p)?p:""};
const darajaLocks=new Set();
async function darajaCredit(p,receipt,amountPaid){if(darajaLocks.has(p._id))return false;darajaLocks.add(p._id);
 try{const cur=await getById("pays",p._id);if(!cur||cur.status!=="pending")return false;
  if(amountPaid!==undefined&&Math.round(+amountPaid)!==Math.round(cur.amount)){await update("pays",cur._id,{status:"failed",error:"Paid amount mismatch"});return false}
  await update("pays",cur._id,{status:"processing"});await incCoins(cur.user,cur.coins);await referralDeposit(cur.user,cur.coins);
  await update("pays",cur._id,{status:"success",mpesaReceipt:receipt||cur.mpesaReceipt||"",paidAt:new Date().toISOString()});return true}
 finally{darajaLocks.delete(p._id)}}
app.post("/api/pay/daraja/stk",auth(),wrap(async(req,res)=>{const x=await siteSettings();
 if(!darajaOk(x))throw new Error("Auto payment temporarily unavailable — use manual M-Pesa below.");
 const phone=normPhone(req.body.phone);if(!phone)throw new Error("Enter a valid M-Pesa number e.g. 0712345678");
 const amountKsh=Math.round(+req.body.amountKsh||0);const coins=creditCentsForKsh(amountKsh);
 if(!(amountKsh>=50))throw new Error("Minimum top-up is KSh 50");
 const ts=darajaStamp(),ref="ADEZ"+Date.now().toString(36).toUpperCase().slice(-8);
 const {ok,j}=await darajaPost(x,"/mpesa/stkpush/v1/processrequest",{BusinessShortCode:x.darajaShortcode,Password:darajaPw(x,ts),Timestamp:ts,TransactionType:x.darajaTxType,Amount:amountKsh,PartyA:phone,PartyB:x.darajaPartyB||x.darajaShortcode,PhoneNumber:phone,CallBackURL:baseOf(req)+"/api/pay/daraja/callback",AccountReference:ref,TransactionDesc:"ADEZGAINS"});
 if(!ok||String(j.ResponseCode)!=="0"||!j.CheckoutRequestID)throw new Error(j.errorMessage||j.ResponseDescription||j.CustomerMessage||"STK Push failed — try manual M-Pesa");
 const p=await create("pays",{user:req.user._id,ref,coins,amount:amountKsh,status:"pending",type:"daraja",title:"M-Pesa STK top-up",phone,checkoutRequestId:j.CheckoutRequestID,merchantRequestId:j.MerchantRequestID||""});
 res.json({ok:1,id:p._id,ref,status:"pending",coins,amountKsh,message:j.CustomerMessage||"Check your phone and enter M-Pesa PIN to complete payment."})}));
app.post("/api/pay/daraja/callback",wrap(async(req,res)=>{const cb=req.body?.Body?.stkCallback||{};
 const p=await findOne("pays",y=>y.type==="daraja"&&y.checkoutRequestId===cb.CheckoutRequestID);
 if(p){if(+cb.ResultCode===0){const items={};for(const i of cb.CallbackMetadata?.Item||[])items[i.Name]=i.Value;
   await darajaCredit(p,String(items.MpesaReceiptNumber||""),items.Amount)}
  else if(p.status==="pending")await update("pays",p._id,{status:"failed",error:String(cb.ResultDesc||"Payment cancelled/failed"),resultCode:cb.ResultCode})}
 res.json({ResultCode:0,ResultDesc:"Accepted"})}));
app.get("/api/pay/daraja/status/:id",auth(),wrap(async(req,res)=>{let p=await getById("pays",req.params.id);
 if(!p||p.type!=="daraja"||(p.user!==req.user._id&&req.user.role!=="admin"))throw new Error("Payment not found");
 const x=await siteSettings();
 if(p.status==="pending"&&darajaOk(x)&&Date.now()-new Date(p.createdAt||0).getTime()>15000&&Date.now()-(p.lastQueryAt||0)>10000){
  p=await update("pays",p._id,{lastQueryAt:Date.now()});const ts=darajaStamp();
  try{const{j}=await darajaPost(x,"/mpesa/stkpushquery/v1/query",{BusinessShortCode:x.darajaShortcode,Password:darajaPw(x,ts),Timestamp:ts,CheckoutRequestID:p.checkoutRequestId});
   if(String(j.ResultCode)==="0")await darajaCredit(p,"",undefined);
   else if(j.ResultCode!==undefined&&!/processing|pending/i.test(String(j.ResultDesc||""))&&p.status==="pending")await update("pays",p._id,{status:"failed",error:String(j.ResultDesc||"Payment failed"),resultCode:j.ResultCode});
  }catch{}}
 p=await getById("pays",p._id);
 res.json({ok:1,id:p._id,ref:p.ref,status:p.status,coins:p.coins,amountKsh:p.amount,mpesaReceipt:p.mpesaReceipt||"",error:p.error||"",balance:(await getById("users",req.user._id))?.coins||0})}));
initDb().then(async () => { await seed(); console.log("ADEZGAINS ready (SMM only), db:", dbMode); }).catch(e => console.error(e));
app.listen(PORT, () => console.log("ADEZGAINS on :" + PORT));
