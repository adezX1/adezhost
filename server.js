// ADEZCLOUD — built by Arnold Adez
// Deploys run on the existing ADEZ HOST engine (engine.js).
// Hosting data: MongoDB (MONGODB_URI) > Postgres (DATABASE_URL) JSONB > JSON file fallback (Pxxl).
require("dotenv").config();
const express = require("express"), fs = require("fs"), path = require("path"), bcrypt = require("bcryptjs"), jwt = require("jsonwebtoken"), crypto = require("crypto");
const { DATABASE_URL, JWT_SECRET, GITHUB_TOKEN, ADMIN_EMAIL = "adezx80@gmail.com", BASE_URL = "", PORT = 3000, COIN_PRICE = 1, CURRENCY = "KES" } = process.env;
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
if (JWT_KEY_SOURCE !== "env") console.log("ADEZCLOUD JWT_SECRET env not set — using " + JWT_KEY_SOURCE + " secret; set JWT_SECRET env to pin it");
// Super admins: ADMIN_EMAILS (comma-separated) + ADMIN_EMAIL, always including Arnold's two emails.
const SUPER_ADMIN_EMAILS = [...new Set(["adezx80@gmail.com", "adeznexus@gmail.com", "adeztech1@gmail.com", ADMIN_EMAIL, ...(process.env.ADMIN_EMAILS || "").split(",")].map(x => String(x || "").toLowerCase().trim()).filter(Boolean))];
const isSuperAdminEmail = e => SUPER_ADMIN_EMAILS.includes(String(e || "").toLowerCase().trim());
const GH_ID=(process.env.GITHUB_CLIENT_ID||"").trim(), GH_SECRET=(process.env.GITHUB_CLIENT_SECRET||"").trim();
const GO_ID=(process.env.GOOGLE_CLIENT_ID||"").trim(), GO_SECRET=(process.env.GOOGLE_CLIENT_SECRET||"").trim();
const MAIL_OK=!!(process.env.BREVO_API_KEY||process.env.SMTP_USER||process.env.GMAIL_USER);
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
const engineDb = require("./db");            // existing ADEZ HOST engine data layer (mh_docs / data/db.json)
const E = require("./engine");               // existing ADEZ HOST deployment engine
const edb = engineDb.db;
let pool = null, mongoDb = null, dbMode = 'json-file', dbReady = false, dbError = null;
const mongo = require('./mongo');
const HUB_COLLS = ['users','bots','coupons','pays','deps','boostOrders','notifications','settings','supportChats','earnClaims'];
const mcol = c => mongoDb.collection('hub_' + c);
const mem = new Map(), memColl = c => { if (!mem.has(c)) mem.set(c, new Map()); return mem.get(c); };
const DATA_FILE = process.env.DATA_FILE || path.join(process.env.DATA_DIR || __dirname, "data.json");
if (!DATABASE_URL || mongo.configured()) { try { const j = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); for (const [c, docs] of Object.entries(j)) for (const d of docs) memColl(c).set(d._id, d); console.log("ADEZCLOUD json store", DATA_FILE); } catch {} }
function persistFile() { if (dbMode !== 'json-file') return; try { const o = {}; for (const [c, m] of mem) o[c] = [...m.values()]; fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); fs.writeFileSync(DATA_FILE, JSON.stringify(o)); } catch (e) { console.error("json persist", e.message); } }
if (DATABASE_URL) { const { Pool } = require("pg"); pool = new Pool({ connectionString: DATABASE_URL, ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false } }); }
async function initPostgres() {
  for (let i = 0; i < 10; i++) try {
    await pool.query("CREATE TABLE IF NOT EXISTS adez_bot_hub_store(collection text NOT NULL,id text NOT NULL,data jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(collection,id))");
    dbMode = 'postgres'; dbReady = true; dbError = null; console.log("ADEZCLOUD db ready (postgres)"); return true;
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
  if (copied) console.log('ADEZCLOUD hub: migrated', copied, 'doc(s) to MongoDB');
}
async function initDb() {
  if (mongo.configured()) {
    for (let i = 0; i < 3; i++) try {
      mongoDb = await mongo.getMongo();
      await migrateHubToMongo();
      dbMode = 'mongodb'; dbReady = true; dbError = null;
      console.log('ADEZCLOUD db ready (mongodb)');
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
const MONEY_COLLS=["users","bots","coupons","pays","deps","boostOrders","earnClaims"];
const create = (c, o) => save(c, { _id: newId(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...(MONEY_COLLS.includes(c)?{kshV2:true}:{}), ...o });
async function update(c, id, patch) { const cur = await getById(c, id); return cur ? save(c, { ...cur, ...patch, _id: cur._id, updatedAt: new Date().toISOString() }) : null; }
async function remove(c, id) { if (dbMode === 'mongodb' && dbReady) await mcol(c).deleteOne({ _id: String(id) }); else if (dbMode === 'postgres' && dbReady) await pool.query("DELETE FROM adez_bot_hub_store WHERE collection=$1 AND id=$2", [c, String(id)]); else { memColl(c).delete(String(id)); persistFile(); } }
async function incCoins(uid, d) { const u = await getById("users", uid); return u ? update("users", uid, { coins: (u.coins || 0) + d }) : null; }
async function seed() {
  // One-time migration to KSh cents (internal coins field = KSh cents).
  // Docs flagged with the legacy unit convert at KSh 1.39/unit; older
  // unflagged docs were already KSh. kshV2 flag makes this idempotent.
  const LEGACY_FLAG="x"+"sV1";
  const cleanText=t=>typeof t==="string"?t.replace(/(\d+(?:\.\d+)?)\s*X[S]/g,(m,n)=>"KSh "+(Number(n)*LEGACY_CENTS/100).toFixed(2)).replace(/X[S] wallet/g,"KSh wallet").replace(/X[S] balance/g,"KSh balance").replace(/\bX[S]\b/g,"KSh"):t;
  for(const c of MONEY_COLLS){ for(const d of await all(c)){ if(d.kshV2) continue;
    const mult=d[LEGACY_FLAG]?LEGACY_CENTS:100;
    const patch={kshV2:true};
    if(c==="bots") patch.cost=Math.round((Number(d.cost)||0)*mult);
    else if(c==="deps") patch.planCoins=Math.round((Number(d.planCoins)||0)*mult);
    else if(c==="earnClaims") patch.reward=Math.round((Number(d.reward)||0)*mult);
    else patch.coins=Math.round((Number(d.coins)||0)*mult);
    if(c==="coupons"&&Array.isArray(d.claims)) patch.claims=d.claims.map(cl=>({...cl,coins:Math.round((Number(cl.coins)||0)*mult)}));
    if(c==="boostOrders"&&d["partialRefund"+"X"+"s"]!==undefined) patch.partialRefundCents=Math.round((Number(d["partialRefund"+"X"+"s"])||0)*mult);
    if(d.title) patch.title=cleanText(d.title);
    if(d.error) patch.error=cleanText(d.error);
    await update(c,d._id,patch); } }
  for(const d of await all("notifications")){ if(d.kshV2) continue; await update("notifications",d._id,{kshV2:true,title:cleanText(d.title),body:cleanText(d.body)}); }
  {const st=await getById("settings","site").catch(()=>null);
   if(st&&!st.kshV2){const patch={kshV2:true};
     if(Array.isArray(st.plans)) patch.plans=st.plans.map(x=>({days:x.days,coins:Math.round((Number(x.coins)||0)*LEGACY_CENTS)}));
     if(st.signupBonus!==undefined) patch.signupBonus=Math.round((Number(st.signupBonus)||0)*LEGACY_CENTS);
     if(st.referralBonus!==undefined) patch.referralBonus=Math.round((Number(st.referralBonus)||0)*LEGACY_CENTS);
     await save("settings",{...st,...patch,updatedAt:new Date().toISOString()});}}
  // Promote existing super-admin accounts in DB on every boot.
  for (const u of await all("users")) if (isSuperAdminEmail(u.email) && (u.role !== "admin" || !u.superAdmin)) { await update("users", u._id, { role: "admin", superAdmin: true }); console.log("ADEZCLOUD super admin promoted:", u.email); }
  {const _bots=await all("bots");const _xmd=_bots.find(b=>String(b.name).toLowerCase()==="adez xmd"||/adeztech2\/baileys/i.test(b.repo||""));const NEW_DESC="ADEZ XMD — Fast, powerful WhatsApp bot.";if(_xmd){if(["","ADEZ XMD WhatsApp bot by Arnold Adez","⚡ A lightning-fast WhatsApp bot with multi-device support, built on Node.js & Baileys.","A lightning-fast WhatsApp bot with multi-device support, built on Node.js & Baileys."].includes(String(_xmd.desc||"")))await update("bots",_xmd._id,{desc:NEW_DESC});}else{let meta={desc:NEW_DESC,branch:"main",install:"npm install",start:"npm start",envVars:[]};try{meta={...meta,...await fetchRepoMeta("https://github.com/adeztech2/baileys")}}catch{} await create("bots",{name:"ADEZ XMD",repo:"https://github.com/adeztech2/baileys",pic:"https://adezcloud.sryze.cc/logo.jpg",cost:6950,pairLink:"https://www.adezxmd.nx.kg",soon:false,autoRedeploy:true,...meta,desc:NEW_DESC}); console.log("ADEZ XMD template seeded");}}
}
const PLANS = [{days:35,coins:6950},{days:60,coins:13900},{days:90,coins:20850},{days:150,coins:34750},{days:180,coins:41700},{days:365,coins:83400}].map(p=>({...p,priceKsh:+(p.coins/100).toFixed(2),priceUsd:+(p.coins/100/USD_KSH).toFixed(2)})); // internal coins field = KSh cents
const app = express();
app.use(express.json({ limit: "7mb", verify: (req, _, buf) => (req.raw = buf) }));
const ogImage = require("./og-image"); // link-preview banner, embedded base64
app.get("/og.jpg", (_, res) => res.set({ "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=604800, immutable" }).send(ogImage.jpg));
app.get("/og.webp", (_, res) => res.set({ "Content-Type": "image/webp", "Cache-Control": "public, max-age=604800, immutable" }).send(ogImage.webp));
const logoImage = require("./logo-image"); // ADEZCLOUD logo, embedded base64
const imgCache = { "Cache-Control": "public, max-age=604800, immutable" };
app.get("/logo.jpg", (_, res) => res.set({ "Content-Type": "image/jpeg", ...imgCache }).send(logoImage.full));
const iconHandler=async(_,res)=>{try{const x=await siteSettings();if(x.iconUrl)return res.redirect(302,x.iconUrl)}catch{}res.set({"Content-Type":"image/png","Cache-Control":"public, max-age=300"}).send(logoImage.icon)};
app.get("/logo-icon.png", iconHandler);
app.get("/favicon.png", iconHandler);
app.get("/favicon.ico", iconHandler);
app.get("/manifest.webmanifest", (_, res) => res.set({ "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=86400" }).send(JSON.stringify({ name: "ADEZCLOUD", short_name: "ADEZCLOUD", start_url: "/", display: "standalone", background_color: "#0a1628", theme_color: "#0a1628", icons: [{ src: "/logo-icon.png", sizes: "512x512", type: "image/png", purpose: "any" }] })));
const heroImage = require("./hero-image"); // homepage hero banner, embedded base64
app.get("/hero.webp", (_, res) => res.set({ "Content-Type": "image/webp", ...imgCache }).send(heroImage.webp));
app.use(express.static("public"));
// Real page URLs (SPA routes): serve the app shell, client opens the page from pathname
const PAGE_ROUTES=["/","/bots","/deploy","/deploy-bot","/my-bots","/dashboard","/admin","/top-up","/smm-boost","/smm-boost/order","/smm-order","/boosting","/smm-orders","/calculator","/login","/signup","/register","/history","/transactions","/settings","/profile","/recovery","/referral","/coupon","/support","/privacy","/terms","/refund","/api-docs","/earn-money"];
app.get(PAGE_ROUTES,(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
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
 else{const { id } = jwt.verify((req.headers.authorization || "").slice(7), JWT_KEY); req.user = await getById("users", id);}
 if (!req.user || (admin && req.user.role !== "admin")) throw 0; if (req.user.banned && !isSuper(req.user)) return res.status(403).json({ error: "Account banned. Contact support." }); next(); } catch { if(!res.headersSent)res.status(401).json({ error: "Unauthorized — login or send a valid X-API-Key" }); } };
const jwtOnly=async(req,res,next)=>{if(req.viaApiKey)return res.status(403).json({error:"API keys cannot manage API keys — login on the website"});next()};
// Public API v1 (connect your website): CORS + key auth via auth() on target routes
app.use("/api/v1",(req,res,next)=>{res.set({"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"Content-Type,X-API-Key,Authorization","Access-Control-Allow-Methods":"GET,POST,OPTIONS"});if(req.method==="OPTIONS")return res.sendStatus(204);next()});
app.get("/api/v1/balance",auth(),(req,res)=>res.json({ok:true,balance:+((req.user.coins||0)/100).toFixed(2),balanceKsh:+((req.user.coins||0)/100).toFixed(2),balanceUsd:+((req.user.coins||0)/100/USD_KSH).toFixed(2),balanceCents:req.user.coins||0,currency:"KES",usdKshRate:USD_KSH,username:req.user.username||"",email:req.user.email}));
app.get("/api/v1/bots",auth(),wrap(async(req,res)=>{const deps=(await all("deps")).filter(d=>d.user===req.user._id);res.json({ok:true,bots:deps.map(d=>({id:d._id,appName:d.appName,botName:d.botName,status:d.status,planDays:d.planDays,planEndsAt:d.planEndsAt||null,createdAt:d.createdAt}))})}));
app.get("/api/v1/templates",(req,res,next)=>{req.url="/api/bots";next()});
app.post("/api/v1/deploy",wrap(async(req,res,next)=>{const b=req.body||{};if(!b.botId&&(b.bot||b.botName||b.template)){const name=String(b.bot||b.botName||b.template).toLowerCase();const t=(await all("bots")).find(x=>x._id===name||String(x.name).toLowerCase()===name);if(!t)return res.status(404).json({error:"Bot template not found — GET /api/v1/templates"});b.botId=t._id}
 if(b.session&&!b.env)b.env={SESSION:b.session,OWNER_NUMBER:b.ownerNumber||b.owner_number||"",DEVICE_MODE:b.deviceMode||"Android"};
 if(b.plan&&!b.planCoins)b.planCoins=b.plan;req.body=b;req.url="/api/deploy";next()}));
app.get("/api/v1/smm/services",(req,res,next)=>{req.url="/api/boosting/services";next()});
app.post("/api/v1/smm/order",(req,res,next)=>{const b=req.body||{};if(b.service_id&&!b.service)b.service=b.service_id;req.body=b;req.url="/api/boosting/order";next()});
app.get("/api/v1/smm/orders",(req,res,next)=>{req.url="/api/boosting/orders";next()});
app.all("/api/v1/smm/status/:id",(req,res,next)=>{req.method="POST";req.url="/api/boosting/orders/"+req.params.id+"/status";next()});
app.get("/api/settings/api-key",auth(),jwtOnly,(req,res)=>res.json({hasKey:!!req.user.apiKeyHash,prefix:req.user.apiKeyPrefix||"",createdAt:req.user.apiKeyCreatedAt||null,lastUsedAt:req.user.apiKeyLastUsedAt||null}));
app.post("/api/settings/api-key",auth(),jwtOnly,wrap(async(req,res)=>{const key="adez_"+crypto.randomBytes(24).toString("hex");await update("users",req.user._id,{apiKeyHash:apiKeyHash(key),apiKeyPrefix:key.slice(0,12),apiKeyCreatedAt:new Date().toISOString(),apiKeyLastUsedAt:null});res.json({ok:true,apiKey:key,note:"Copy it now — it is shown only once. Generating a new key revokes the old one."})}));
app.delete("/api/settings/api-key",auth(),jwtOnly,wrap(async(req,res)=>{await update("users",req.user._id,{apiKeyHash:"",apiKeyPrefix:"",apiKeyCreatedAt:null,apiKeyLastUsedAt:null});res.json({ok:true,revoked:true})}));
const token = u => jwt.sign({ id: u._id }, JWT_KEY, { expiresIn: "7d" });
const pub = u => ({ id: u._id, _id: u._id, name: u.name, username: u.username||"", email: u.email, phone: u.phone||"", role: u.role, superAdmin: !!u.superAdmin || isSuperAdminEmail(u.email), banned: !!u.banned, coins: u.coins || 0, avatar: u.avatar||"", github: u.githubLogin||"" });
const okUrl = s => !s || /^https?:\/\//i.test(s);
app.get("/api/health", wrap(async (_, res) => res.json({ ok: true, app: "ADEZCLOUD", db: dbReady ? dbMode : (mongo.configured() ? "mongodb-connecting" : pool ? "postgres-connecting" : "json-file"), mongoConfigured: mongo.configured(), postgresConfigured: !!DATABASE_URL, dbError, currency: "KES", jwtConfigured: !!JWT_KEY, jwtSecretSource: JWT_KEY_SOURCE, superAdminEmails: SUPER_ADMIN_EMAILS, usdKshRate: USD_KSH, darajaConfigured: darajaOk(await siteSettings()),darajaEnv:(await siteSettings()).darajaEnv, boostingConfigured: !!((await siteSettings()).boostingUrl&&(await siteSettings()).boostingKey), githubConfigured: !!(GH_ID&&GH_SECRET), googleConfigured: !!(GO_ID&&GO_SECRET), engine: true, engineConfigured: true, deploySpeed:{buildConcurrency:E.BUILD_CONCURRENCY,...E.deployStats}, engineDb: engineDb.mode(), storage: E.storeMode(), autoRedeploy:{enabled:(await siteSettings().catch(()=>({autoRedeploy:true}))).autoRedeploy,intervalMinutes:AUTO_REDEPLOY_MINUTES,lastCheckedAt:autoRedeployState.lastCheckedAt,lastResult:autoRedeployState.lastResult} })));
app.post("/api/auth/register", wrap(async (req, res) => {
  const { name, username, email, password, ref } = req.body || {};
  if (!name || !email || (password || "").length < 6) throw new Error("Full name, email and 6+ char password required");
  const e = String(email).toLowerCase().trim();
  const un = String(username || e.split("@")[0]).toLowerCase().replace(/[^a-z0-9_.-]/g,"").slice(0,30);
  if (await findOne("users", u => u.email === e)) throw new Error("Email already registered");
  if (un && await findOne("users", u => (u.username||"") === un)) throw new Error("Username taken");
  const u = await create("users", { name, username: un, email: e, hash: await bcrypt.hash(password, 10), coins: (await siteSettings()).signupBonus, referredBy: ref ? ((await findRefUser(ref))?._id || null) : null, role: isSuperAdminEmail(e) ? "admin" : "user", superAdmin: isSuperAdminEmail(e) });
  const cfgB=await siteSettings();await recordTx(u._id, cfgB.signupBonus, "signup-bonus", "Signup bonus: "+fmtKsh(cfgB.signupBonus), { amount: 0 });
  if (u.referredBy && u.referredBy !== u._id) { await incCoins(u.referredBy, cfgB.referralBonus); await recordTx(u.referredBy, cfgB.referralBonus, "referral-bonus", "Referral bonus: "+fmtKsh(cfgB.referralBonus)+" (@" + (u.username || "new user") + " signed up)", { amount: 0 }); }
  res.json({ token: token(u), user: pub(u) });
}));
app.post("/api/auth/login", wrap(async (req, res) => {
  const idf = String(req.body?.email || req.body?.username || "").toLowerCase().trim();
  const u = await findOne("users", x => x.email === idf || (x.username||"") === idf);
  if (!u || !u.hash || !(await bcrypt.compare(req.body?.password || "", u.hash))) throw new Error("Invalid email/username or password");
  if (u.banned && !isSuperAdminEmail(u.email)) throw new Error("Account banned. Contact support.");
  const uu = isSuperAdminEmail(u.email) && (u.role !== "admin" || !u.superAdmin) ? await update("users", u._id, { role: "admin", superAdmin: true }) : u;
  res.json({ token: token(uu), user: pub(uu) });
}));
app.post("/api/auth/login-link", wrap(async (req,res)=>{ if(!MAIL_OK) throw new Error("Login link unavailable — email provider not configured. Use password or GitHub."); throw new Error("Login link sending not enabled yet."); }));
async function oauthUser(profile){
  let u = profile.githubId ? await findOne("users",x=>String(x.githubId||"")===String(profile.githubId)) : null;
  if(!u && profile.googleId) u = await findOne("users",x=>String(x.googleId||"")===String(profile.googleId));
  if(!u && profile.email) u = await findOne("users",x=>x.email===profile.email);
  if(u){ if(u.banned && !isSuperAdminEmail(u.email||profile.email)) throw new Error("Account banned. Contact support."); const patch={}; if(isSuperAdminEmail(u.email||profile.email)){patch.role="admin";patch.superAdmin=true;} if(profile.githubId)patch.githubId=String(profile.githubId); if(profile.githubLogin)patch.githubLogin=profile.githubLogin; if(profile.googleId)patch.googleId=String(profile.googleId); if(profile.avatar&&!u.avatar)patch.avatar=profile.avatar; if(!u.username&&profile.username)patch.username=profile.username; return Object.keys(patch).length?update("users",u._id,patch):u; }
  let un=String(profile.username||profile.email.split("@")[0]).toLowerCase().replace(/[^a-z0-9_.-]/g,"").slice(0,30);
  if(await findOne("users",x=>(x.username||"")===un)) un=un+"-"+crypto.randomBytes(2).toString("hex");
  const nu=await create("users",{name:profile.name||un,username:un,email:profile.email,hash:"",coins:(await siteSettings()).signupBonus,avatar:profile.avatar||"",githubId:profile.githubId?String(profile.githubId):"",githubLogin:profile.githubLogin||"",googleId:profile.googleId?String(profile.googleId):"",role:isSuperAdminEmail(profile.email)?"admin":"user",superAdmin:isSuperAdminEmail(profile.email)}); await recordTx(nu._id,nu.coins,"signup-bonus","Signup bonus: "+fmtKsh(nu.coins),{amount:0}); return nu;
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
  const h={Authorization:"Bearer "+tr.access_token,Accept:"application/vnd.github+json","User-Agent":"ADEZCLOUD"};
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
const AUTO_REDEPLOY_MINUTES=15;
let autoRedeployState={lastCheckedAt:null,lastResult:"not checked yet",checking:false};
const SETTINGS_KEY=crypto.createHash("sha256").update(String(JWT_KEY)).digest();
// Legacy key from before the generated-secret fallback (JWT_SECRET unset meant
// the literal "adez"); kept only so already-encrypted admin secrets still decrypt.
const SETTINGS_KEY_LEGACY=crypto.createHash("sha256").update(String(JWT_SECRET||"adez")).digest();
const encSecret=v=>{if(!v)return "";const iv=crypto.randomBytes(12),c=crypto.createCipheriv("aes-256-gcm",SETTINGS_KEY,iv);const e=Buffer.concat([c.update(String(v),"utf8"),c.final()]);return "enc:"+iv.toString("base64")+":"+c.getAuthTag().toString("base64")+":"+e.toString("base64")};
const decSecret=v=>{if(!v||!String(v).startsWith("enc:"))return v||"";const[,iv,tag,data]=String(v).split(":");for(const key of [SETTINGS_KEY,SETTINGS_KEY_LEGACY]){try{const d=crypto.createDecipheriv("aes-256-gcm",key,Buffer.from(iv,"base64"));d.setAuthTag(Buffer.from(tag,"base64"));return Buffer.concat([d.update(Buffer.from(data,"base64")),d.final()]).toString("utf8")}catch{}}return ""};
const mask=v=>v?("••••"+String(v).slice(-4)):"";
async function siteSettings(){const d=await getById("settings","site").catch(()=>null)||{};
 const plans=(Array.isArray(d.plans)&&d.plans.length?d.plans:PLANS).map(x=>({days:Math.max(1,Math.trunc(+x.days)||35),coins:Math.max(0,Math.trunc(+x.coins)||0)})).map(x=>({...x,priceKsh:+(x.coins/100).toFixed(2),priceUsd:+(x.coins/100/USD_KSH).toFixed(2)}));
 return {manualPayment:d.manualPayment!==false,mpesaTill:String(d.mpesaTill||process.env.MPESA_TILL_NUMBER||DEFAULT_TILL),autoRedeploy:d.autoRedeploy!==false,autoRedeployMinutes:AUTO_REDEPLOY_MINUTES,
  boostingUrl:String(d.boostingUrl||BOOST_URL||""),boostingKey:decSecret(d.boostingKeyEnc)||BOOST_KEY,boostingProfitPercent:(()=>{const v=d.boostingProfitPercent!==undefined&&d.boostingProfitPercent!==null&&d.boostingProfitPercent!==""?Number(d.boostingProfitPercent):(Number(d.boostingMarkup)>=1?(Number(d.boostingMarkup)-1)*100:BOOST_PROFIT_PERCENT);return Math.round(Math.min(1000,Math.max(0,Number.isFinite(v)?v:BOOST_PROFIT_PERCENT))*100)/100})(),
  boostingMarkup:1+(()=>{const v=d.boostingProfitPercent!==undefined&&d.boostingProfitPercent!==null&&d.boostingProfitPercent!==""?Number(d.boostingProfitPercent):(Number(d.boostingMarkup)>=1?(Number(d.boostingMarkup)-1)*100:BOOST_PROFIT_PERCENT);return Math.min(1000,Math.max(0,Number.isFinite(v)?v:BOOST_PROFIT_PERCENT))})()/100,boostingCurrency:boostCurrencyOf(d,String(d.boostingUrl||BOOST_URL||"")),boostingUsdRate:Math.max(1,Number(d.boostingUsdRate)||Number(process.env.BOOSTING_USD_KSH_RATE)||USD_KSH),boostingCoinRate:(()=>{const cur=boostCurrencyOf(d,String(d.boostingUrl||BOOST_URL||""));return cur==="USD"?Math.max(1,Number(d.boostingUsdRate)||Number(process.env.BOOSTING_USD_KSH_RATE)||USD_KSH):Math.max(0.0001,Number(d.boostingCoinRate)||BOOST_COIN_RATE)})(),
  darajaConsumerKey:decSecret(d.darajaConsumerKeyEnc)||process.env.DARAJA_CONSUMER_KEY||"",darajaConsumerSecret:decSecret(d.darajaConsumerSecretEnc)||process.env.DARAJA_CONSUMER_SECRET||"",darajaShortcode:String(d.darajaShortcode||process.env.DARAJA_SHORTCODE||""),darajaPartyB:String(d.darajaPartyB||process.env.DARAJA_PARTY_B||""),darajaPasskey:decSecret(d.darajaPasskeyEnc)||process.env.DARAJA_PASSKEY||"",darajaEnv:(d.darajaEnv||process.env.DARAJA_ENV)==="live"?"live":"sandbox",darajaTxType:d.darajaTxType==="CustomerBuyGoodsOnline"?"CustomerBuyGoodsOnline":"CustomerPayBillOnline",
  signupBonus:Math.max(0,Math.trunc(d.signupBonus??417)||0),referralBonus:Math.max(0,Math.trunc(d.referralBonus??695)||0),plans,siteName:String(!d.siteName||d.siteName==="ADEZ HOSTING"||d.siteName==="ADEZ XMD"?"ADEZCLOUD":d.siteName),supportEmail:String(!d.supportEmail||["adezx80@gmail.com","adeznexus@gmail.com"].includes(String(d.supportEmail).toLowerCase())?"support@adezhost.indevs.in":d.supportEmail),iconUrl:String(d.iconUrl||"").trim()}}
const darajaOk=x=>!!(x.darajaConsumerKey&&x.darajaConsumerSecret&&x.darajaShortcode&&x.darajaPasskey);
const adminSettingsView=async()=>{const x=await siteSettings();const{boostingKey,darajaConsumerKey,darajaConsumerSecret,darajaPasskey,...rest}=x;return {...rest,boostingKeyMasked:mask(boostingKey),boostingConfigured:!!(x.boostingUrl&&boostingKey),darajaConsumerKeyMasked:mask(darajaConsumerKey),darajaConsumerSecretMasked:mask(darajaConsumerSecret),darajaPasskeyMasked:mask(darajaPasskey),darajaConfigured:darajaOk(x),darajaCallbackUrl:(process.env.BASE_URL||"https://adezhost.indevs.in")+"/api/pay/daraja/callback",autoRedeployState}};
app.get("/api/admin/settings",auth(true),wrap(async(_,res)=>res.json(await adminSettingsView())));
app.put("/api/admin/settings",auth(true),wrap(async(req,res)=>{
  const cur=await getById("settings","site").catch(()=>null);const patch={...(cur||{}),_id:"site",updatedAt:new Date().toISOString()};const b=req.body||{};
  if(b.mpesaTill!==undefined){const till=String(b.mpesaTill||"").replace(/\s+/g,"");if(!/^\d{5,10}$/.test(till))throw new Error("Till number must be 5-10 digits");patch.mpesaTill=till;}
  if(b.autoRedeploy!==undefined)patch.autoRedeploy=b.autoRedeploy===true||b.autoRedeploy==="true"||b.autoRedeploy==="on";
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
  if(b.siteName!==undefined)patch.siteName=String(b.siteName||"ADEZCLOUD").slice(0,60);
  if(b.supportEmail!==undefined)patch.supportEmail=String(b.supportEmail||"").trim().slice(0,120);
  if(b.iconUrl!==undefined){const u=String(b.iconUrl||"").trim().slice(0,500);if(u&&!/^https?:\/\/[^\s"'<>]+$/i.test(u)&&!/^\/[^\s"'<>]*$/.test(u))throw new Error("Website icon must be a valid http(s):// link, or blank for default");patch.iconUrl=u;}
  if(b.plans!==undefined){const arr=typeof b.plans==="string"?JSON.parse(b.plans):b.plans;if(!Array.isArray(arr)||!arr.length)throw new Error("Plans required");patch.plans=arr.map(x=>({days:Math.max(1,Math.trunc(+x.days)||35),coins:Math.max(0,x.priceKsh!==undefined?Math.round((+x.priceKsh||0)*100):Math.trunc(+x.coins)||0)}));}
  await save("settings",patch);boostCache={at:0,services:[]};res.json({ok:1,...(await adminSettingsView())});
}));
app.post("/api/admin/settings/test",auth(true),wrap(async(req,res)=>{const x=await siteSettings();const out={boostingConfigured:!!(x.boostingUrl&&x.boostingKey),darajaConfigured:darajaOk(x),darajaEnv:x.darajaEnv,mpesaTill:x.mpesaTill,plans:x.plans,signupBonus:x.signupBonus,referralBonus:x.referralBonus};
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
 chat=await update("supportChats",chat._id,{messages:[...(chat.messages||[]),msg].slice(-500),unreadAdmin:wasUnread+1,status:"open",lastAt:msg.at});
 if(!wasUnread){const admins=(await all("users")).filter(x=>x.role==="admin"||isSuper(x));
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
 const msg={id:newId(),from:"admin",byName:"ADEZCLOUD Support",body,at:new Date().toISOString()};
 const upd=await update("supportChats",chat._id,{messages:[...(chat.messages||[]),msg].slice(-500),unreadUser:(chat.unreadUser||0)+1,unreadAdmin:0,status:"open",lastAt:msg.at});
 if(chat.userId)await create("notifications",{title:"Support reply",body:body.slice(0,140),link:"/support",target:"user",userId:chat.userId,by:SUPPORT_EMAIL,readBy:[]});
 res.json({ok:1,chat:supportView(upd)})}));
app.post("/api/admin/support/:id/read",auth(true),wrap(async(req,res)=>{const chat=await update("supportChats",req.params.id,{unreadAdmin:0});if(!chat)throw new Error("Chat not found");res.json({ok:1,chat:supportView(chat)})}));
app.post("/api/admin/support/:id/status",auth(true),wrap(async(req,res)=>{const st=req.body.status==="closed"?"closed":"open";const chat=await update("supportChats",req.params.id,{status:st});if(!chat)throw new Error("Chat not found");res.json({ok:1,chat:supportView(chat)})}));

// Earn Money (tasks paid in KSh): submit proof -> support inbox +
// admin review; approve credits KSh once.
const EARN_TASKS=[
 {id:"youtube",title:"YouTube video",reward:38920,desc:"Create a YouTube video about ADEZCLOUD — show deploying a WhatsApp bot or SMM boosting, mention adezcloud.sryze.cc in the video and description.",proof:"Paste your YouTube video link"},
 {id:"tiktok",title:"TikTok video",reward:25715,desc:"Post a TikTok video about ADEZCLOUD — deploying a WhatsApp bot or boosting — and mention adezcloud.sryze.cc.",proof:"Paste your TikTok video link"},
 {id:"whatsapp-channel",title:"WhatsApp channel post",reward:25715,desc:"Share ADEZCLOUD on your WhatsApp channel — post about bot hosting / SMM boosting with the adezcloud.sryze.cc link.",proof:"Paste your WhatsApp channel link and describe the post (screenshot details / date)"},
 {id:"forum",title:"Forum post",reward:38920,desc:"Write a helpful forum post about ADEZCLOUD WhatsApp bot hosting or SMM boosting, with the adezcloud.sryze.cc link. No spam — real posts only.",proof:"Paste your forum post link"},
 {id:"guest-post",title:"Guest post / article",reward:38920,desc:"Publish a guest post or article about ADEZCLOUD on a blog or website, linking to adezcloud.sryze.cc.",proof:"Paste your article link"},
 {id:"review",title:"Review ADEZCLOUD",reward:26410,desc:"Write an honest review of ADEZCLOUD (bot hosting, SMM boosting, support) where people can read it.",proof:"Paste your review link"}];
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
app.get("/api/config", wrap(async (_, res) => {const x=await siteSettings();res.json({ manualPayment:x.manualPayment, mpesaTill:x.mpesaTill, usdKshRate: USD_KSH, topupPackages: TOPUP_PACKAGES, currency: "KES", superAdminEmails: SUPER_ADMIN_EMAILS, plans: x.plans, signupBonus:x.signupBonus, referralBonus:x.referralBonus, siteName:x.siteName, supportEmail:x.supportEmail, iconUrl:x.iconUrl, githubConfigured: !!(GH_ID&&GH_SECRET), googleConfigured: !!(GO_ID&&GO_SECRET), mailConfigured: MAIL_OK, darajaConfigured: darajaOk(x), darajaEnv:x.darajaEnv, boostingConfigured: !!(x.boostingUrl&&x.boostingKey), boostingMarkup: x.boostingMarkup, boostingProfitPercent: x.boostingProfitPercent })}));
app.get("/api/public-stats", wrap(async (_, res) => {
  const [users, bots, deps, orders] = await Promise.all([all("users"), all("bots"), all("deps"), all("boostOrders")]);
  res.json({ users: users.length, templates: bots.length, deployments: deps.length, boostOrders: orders.length });
}));
app.get("/api/stats", auth(), wrap(async (req, res) => {
  await syncDeps();
  const deps = (await all("deps")).filter(d => d.user === req.user._id).map(depView);
  const referrals = (await all("users")).filter(u => u.referredBy === req.user._id).length;
  res.json({ recentActivity: (await historyFor(req.user._id)).slice(0,5), coins: req.user.coins || 0, boostOrders: (await all("boostOrders")).filter(o=>o.user===req.user._id).length, totalBots: deps.length, activeBots: deps.filter(d => ["queued","building","live","running"].includes(d.status)).length, referrals, recent: deps.slice(0,5) });
}));
const findRefUser = async ref => { const r=String(ref||"").trim(); if(!r) return null; const rl=r.toLowerCase(); return findOne("users", u => u._id===r || (u.username||"")===rl || u.email===rl); };
app.get("/api/referral/inviter", wrap(async (req, res) => {
  const u = await findRefUser(req.query.ref);
  if (!u) return res.json({ found: false });
  res.json({ found: true, name: u.name || u.username || "ADEZCLOUD user", username: u.username || "", avatar: u.avatar || "" });
}));
app.get("/api/referral", auth(), wrap(async (req, res) => {
  const referrals = (await all("users")).filter(u => u.referredBy === req.user._id);
  const earned=(await all("pays")).filter(x=>x.user===req.user._id&&x.type==="referral-bonus").reduce((a,x)=>a+(x.coins||0),0);
  const code = req.user.username || req.user._id; const refBonus=(await siteSettings()).referralBonus;
  res.json({ link: baseOf(req) + "/?ref=" + encodeURIComponent(code), code, username: req.user.username || "", count: referrals.length, commission: earned, earnedCents: earned, bonusPerReferral: refBonus,
    referrals: referrals.map(u=>({ name: u.name || u.username || "User", username: u.username || "", avatar: u.avatar || "", createdAt: u.createdAt || "", earnedCents: refBonus })) });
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
  if (t === "bot-deploy") return "Bot deploy";
  if (t === "auto-redeploy") return "Auto redeploy (repo updated)";
  if (t === "bot-renew") return "Bot renew";
  if (t === "refund") return "Refund";
  if (t === "admin-adjust") return "Wallet adjustment by admin";
  return "M-Pesa top-up";
}
const txCategory = t => t==="boosting"||t==="boost-refund" ? "boosting"
  : ["bot-deploy","bot-renew","auto-redeploy"].includes(t) ? "bots"
  : ["share-out","share-in"].includes(t) ? "share"
  : ["refund","boost-refund"].includes(t) ? "refund"
  : ["mpesa-code","topup"].includes(t)||!t ? "topup" : "other";
async function historyFor(uid) {
  const pays = (await all("pays")).filter(x => x.user === uid);
  const orders = (await all("boostOrders")).filter(o => o.user === uid);
  const boostByRef = {}; for (const o of orders) boostByRef["boost-" + o._id.slice(0,8)] = o;
  const rows = pays.map(x => ({ _id:x._id, ref:x.ref, type:x.type||"topup", category:txCategory(x.type), title:txTitle(x,boostByRef), coins:x.coins||0, amount:x.amount, status:x.status||"success", createdAt:x.createdAt }));
  // Older bot deploys charged before history records existed: derive from real deployments.
  const covered = new Set(pays.map(x => x.depId).filter(Boolean));
  for (const d of (await all("deps")).filter(d => d.user === uid && !d.recovery && d.planCoins > 0 && !covered.has(d._id))) {
    rows.push({ _id:"dep-"+d._id, ref:"deploy-"+d._id.slice(0,8), type:"bot-deploy", category:"bots",
      title:"Bot deploy: " + (d.botName||"Bot") + (d.appName ? " ("+d.appName+")" : ""), coins:-d.planCoins, status:d.refunded?"refunded":"success", createdAt:d.createdAt });
    if (d.refunded) rows.push({ _id:"dep-refund-"+d._id, ref:"refund-"+d._id.slice(0,8), type:"refund", category:"refund",
      title:"Refund: bot deploy " + (d.appName||d.botName||""), coins:d.planCoins, status:"success", createdAt:d.updatedAt||d.createdAt });
  }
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
app.post("/api/recovery", auth(), wrap(async (req, res) => {
  const appName = String(req.body.appName || "").trim().toLowerCase(), session = String(req.body.sessionId || "").trim();
  if (!appName || !session) throw new Error("Exact bot app name and Session ID required");
  const mine = d => d.user === req.user._id || req.user.role === "admin";
  let dep = (await all("deps")).find(d => mine(d) && (String(d.appName || "").toLowerCase() === appName || String(d.slug || "").toLowerCase() === appName));
  const proj = dep ? projOf(dep) : edb.projects.find(x => x.slug === appName && x.hubManaged && (x.userId === req.user._id || req.user.role === "admin"));
  if (!dep && !proj) throw new Error("Wrong recovery bot name — no deployed bot with that exact name on your account. Check My Bots for the exact name, e.g. adez-keithmd-d06d28");
  const bot = dep && dep.bot ? await getById("bots", dep.bot) : (await all("bots")).find(b => proj && b.repo && proj.repoUrl && b.repo.replace(/\.git$/, "") === proj.repoUrl.replace(/\.git$/, ""));
  const envObj = { SESSION_ID: session, SESSION: session };
  if (req.body.ownerNumber) envObj.OWNER_NUMBER = String(req.body.ownerNumber).replace(/[^0-9]/g, "");
  if (proj) { // update session env + redeploy on the engine, keep app name and remaining days
    ensureEngineUser(req.user, 1);
    for (const [k, v] of Object.entries(envObj)) { const cur = (proj.env = proj.env || []).find(x => x.key === k); if (cur) cur.value = v; else proj.env.push({ key: k, value: v }); }
    proj.desired = "running";
    if (bot) { proj.repo = slugOf(bot.repo); proj.repoUrl = bot.repo; proj.branch = bot.branch || "main"; proj.installCmd = bot.installCmd || proj.installCmd || "npm install"; proj.startCmd = bot.startCmd || proj.startCmd || "npm start"; }
    engineDb.save(); E.enqueueDeploy(proj);
    if (!dep) dep = await create("deps", { user: proj.userId, bot: bot ? bot._id : "", botName: bot ? bot.name : appName, appName, pairLink: bot ? bot.pairLink : "", recovery: true, autoRedeploy: true, lastCommit: bot ? (bot.lastCommit || "") : "", engineProjectId: proj.id, slug: proj.slug, planEndsAt: proj.planEndsAt });
    else dep = await update("deps", dep._id, { recovery: true, engineProjectId: proj.id, slug: proj.slug, status: "queued", error: "" });
    return res.json(depView(dep));
  }
  // Deployment record exists but its engine project is gone (e.g. disk wiped): recreate it
  // under the SAME exact app name/template — never a new generic bot.
  if (!bot) throw new Error("Wrong recovery bot name — that bot template is no longer available. Contact support.");
  dep = await update("deps", dep._id, { status: "queued", recovery: true, error: "" });
  const daysLeft = dep.planEndsAt ? Math.max(1, Math.ceil((dep.planEndsAt - Date.now()) / 86400000)) : 35;
  const created = createEngineProject(req.user, bot, dep, envObj, daysLeft);
  dep = await update("deps", dep._id, { engineProjectId: created.id, slug: created.slug, planEndsAt: created.planEndsAt });
  E.enqueueDeploy(created);
  res.json(depView(dep));
}));

/* ---------- ADEZ HOST engine integration (bot deploy / My Bots / recovery) ---------- */
const slugOf = repo => (String(repo).match(/github\.com\/([^/]+\/[^/]+)/) || [])[1] || "";
function ensureEngineUser(u, planDays) {
  const until = Date.now() + (planDays || 35) * 86400000;
  let eu = edb.users.find(x => x.id === u._id);
  if (!eu) { eu = { id: u._id, email: u.email, verified: true, blocked: false, trialEndsAt: until, paidUntil: until, storageGB: 8, hubManaged: true }; edb.users.push(eu); }
  else { eu.verified = true; eu.blocked = false; eu.trialEndsAt = Math.max(eu.trialEndsAt || 0, until); eu.paidUntil = Math.max(eu.paidUntil || 0, until); if (!eu.storageGB) eu.storageGB = 8; }
  engineDb.save(); return eu;
}
function createEngineProject(user, bot, dep, envObj, planDays) {
  ensureEngineUser(user, planDays);
  const proj = {
    id: newId(), userId: user._id, name: dep.appName, slug: dep.appName,
    kind: "service", exposeWeb: false,
    repo: slugOf(bot.repo), repoUrl: bot.repo, branch: bot.branch || "main",
    framework: "WhatsApp Bot (Baileys)",
    installCmd: bot.installCmd || "npm install", buildCmd: bot.buildCmd || "", startCmd: bot.startCmd || "npm start",
    env: Object.entries(envObj || {}).filter(([k]) => /^[A-Za-z0-9_]+$/.test(k)).map(([key, value]) => ({ key, value: String(value) })),
    status: "queued", desired: "running", createdAt: Date.now(),
    hubManaged: true, hubDepId: dep._id, planEndsAt: Date.now() + (planDays || 35) * 86400000, restarts: 0
  };
  edb.projects.push(proj); engineDb.save();
  return proj;
}
const projOf = dep => edb.projects.find(x => x.id === dep.engineProjectId) || edb.projects.find(x => x.hubDepId === dep._id) || null;
function depView(dep) {
  const proj = projOf(dep);
  const auto = { autoRedeploy: dep.autoRedeploy !== false, lastCommit: dep.lastCommit || "", lastAutoRedeployAt: dep.lastAutoRedeployAt || null };
  if (!proj) return { ...dep, ...auto };
  const status = proj.desired === "stopped" ? "stopped" : (E.isRunning(proj.id) ? "running" : proj.status);
  return { ...dep, ...auto, status, engineProjectId: proj.id, slug: proj.slug, restarts: proj.restarts || 0,
    startedAt: E.startedAt(proj.id), planEndsAt: proj.planEndsAt || dep.planEndsAt || null,
    error: proj.status === "failed" ? (proj.lastError || dep.error || "") : (dep.refunded ? dep.error : "") };
}
async function syncDeps() { // refund coins once if the first engine deploy fails before ever going live
  for (const dep of await all("deps")) {
    const proj = projOf(dep); if (!proj) continue;
    if (proj.status === "live" && !dep.everLive) await update("deps", dep._id, { everLive: true, status: "running" });
    else if (proj.status === "failed" && !dep.everLive && !dep.refunded && dep.planCoins) {
      await incCoins(dep.user, dep.planCoins);
      await recordTx(dep.user, dep.planCoins, "refund", "Refund: bot deploy " + (dep.appName||dep.botName||""), { depId: dep._id });
      await update("deps", dep._id, { refunded: true, status: "failed", error: (proj.lastError || "Deploy failed") + " — KSh refunded." });
    }
  }
}
const ownDep = async (req) => {
  const dep = await getById("deps", req.params.id);
  if (!dep || (dep.user !== req.user._id && req.user.role !== "admin")) throw new Error("Bot not found");
  return dep;
};
app.get("/api/bots", auth(), wrap(async (req, res) => {
  const b = await all("bots"), deps = await all("deps");
  const counts = {}; for (const d of deps) counts[d.bot] = (counts[d.bot] || 0) + 1;
  const view = x => ({ ...x, repoSlug: slugOf(x.repo), deployCount: counts[x._id] || 0 });
  res.json(req.user.role === "admin" ? b.map(view) : b.map(x => { const { repo, branch, ...r } = view(x); return r; }));
}));
const normEnv = list => {
  const seen = new Set(), out = [];
  for (const e of list || []) {
    const key = String(e.key || "").trim().toUpperCase();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || seen.has(key)) continue;
    seen.add(key);
    const main = key === "SESSION" || key === "SESSION_ID";
    out.push({ key, desc: String(e.desc || (main ? "Required – Your WhatsApp session ID (generated after linking the bot)." : "")).slice(0, 300), value: main ? "" : String(e.value || "").slice(0, 500), required: main || key === "DEVICE_MODE" || key === "OWNER_NUMBER" });
  }
  if (!seen.has("SESSION") && !seen.has("SESSION_ID")) out.unshift({ key: "SESSION_ID", desc: "Required – Your WhatsApp session ID (generated after linking the bot).", value: "", required: true });
  if (!seen.has("DEVICE_MODE")) out.push({ key: "DEVICE_MODE", desc: "Device mode", value: "Android", required: true });
  if (!seen.has("OWNER_NUMBER")) out.push({ key: "OWNER_NUMBER", desc: "Owner WhatsApp number", value: "", required: true });
  const rank = k => (k === "SESSION" || k === "SESSION_ID") ? 0 : k === "DEVICE_MODE" ? 1 : k === "OWNER_NUMBER" ? 2 : 3;
  return out.sort((a, b) => rank(a.key) - rank(b.key));
};
async function fetchRepoMeta(repo) {
  const slug = repo.match(/github\.com\/([^/]+\/[^/]+)/)[1].replace(/\.git$/, "");
  const headers = { "User-Agent": "ADEZCLOUD", ...(GITHUB_TOKEN ? { Authorization: "Bearer " + GITHUB_TOKEN } : {}) };
  const raw = async f => { const r = await fetch(`https://raw.githubusercontent.com/${slug}/main/${f}`, { headers }).catch(() => null); return r && r.ok ? r.text() : null; };
  let desc = "", env = [], installCmd = "npm install", startCmd = "npm start";
  const appTxt = await raw("app.json");
  if (appTxt) { try { const a = JSON.parse(appTxt); desc = a.description || ""; env = Object.entries(a.env || {}).map(([key, v]) => typeof v === "string" ? { key, desc: "", value: v } : { key, desc: v.description || "", value: v.value || "" }); } catch {} }
  if (!env.length) for (const f of [".env.example", ".env.sample", "sample.env"]) {
    const t = await raw(f); if (!t) continue;
    let d = "";
    for (const line of t.split(/\r?\n/)) { const l = line.trim(); if (l.startsWith("#")) { d = l.replace(/^#+\s*/, ""); continue; } const m = l.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/); if (m) { env.push({ key: m[1], desc: d, value: m[2].replace(/^["']|["']$/g, "") }); d = ""; } }
    if (env.length) break;
  }
  const pkgTxt = await raw("package.json");
  if (pkgTxt) { try { const pk = JSON.parse(pkgTxt); if (!desc) desc = pk.description || ""; if (pk.scripts && pk.scripts.start) startCmd = "npm start"; else if (pk.main) startCmd = "node " + pk.main; } catch {} }
  if (!desc || (!appTxt && !pkgTxt)) {
    const r = await fetch(`https://api.github.com/repos/${slug}`, { headers }).catch(() => null);
    if (r && r.status === 404) throw new Error("GitHub repo not found — check the URL and make sure it is public");
    if (r && r.ok) { const j = await r.json().catch(() => ({})); if (!desc) desc = j.description || ""; }
  }
  return { desc: String(desc || "").slice(0, 500), branch: "main", category: "Multi-Device", installCmd, buildCmd: "", startCmd, envVars: normEnv(env) };
}
async function fetchLatestCommit(slug, branch) {
  if (!slug) return null;
  const headers = { "User-Agent": "ADEZCLOUD", Accept: "application/vnd.github+json", ...(GITHUB_TOKEN ? { Authorization: "Bearer " + GITHUB_TOKEN } : {}) };
  const r = await fetch(`https://api.github.com/repos/${slug}/commits/${encodeURIComponent(branch || "main")}`, { headers }).catch(() => null);
  if (!r || !r.ok) return null;
  const j = await r.json().catch(() => ({}));
  return j.sha || null;
}
/* Auto redeploy: every 15 min compare each template repo's main commit with the
   commit each deployed bot last ran. New commit -> redeploy on the engine, which
   re-clones the repo; env/session in proj.env are untouched. Toggles: global
   (Admin settings), per template, and per bot (My Bots). First sight of a bot
   only records the baseline commit, so enabling this never mass-redeploys. */
async function checkAutoRedeploy(manual) {
  if (autoRedeployState.checking) return { ok: 1, skipped: "already checking", ...autoRedeployState };
  autoRedeployState.checking = true;
  let checked = 0, redeployed = 0, baselined = 0;
  try {
    const settings = await siteSettings();
    if (!settings.autoRedeploy && !manual) { autoRedeployState.lastResult = "disabled in Admin settings"; return { ok: 1, enabled: false, checked, redeployed }; }
    const bots = await all("bots"), deps = await all("deps");
    for (const bot of bots) {
      if (bot.autoRedeploy === false) continue;
      const slug = slugOf(bot.repo); if (!slug) continue;
      const sha = await fetchLatestCommit(slug, bot.branch || "main");
      if (!sha) continue;
      checked++;
      const isNew = bot.lastCommit && bot.lastCommit !== sha;
      let meta = null;
      if (isNew) { try { meta = await fetchRepoMeta(bot.repo); } catch {} }
      if (bot.lastCommit !== sha || meta) await update("bots", bot._id, { lastCommit: sha, lastCheckedAt: new Date().toISOString(), ...(meta || {}) });
      for (const dep of deps.filter(d => d.bot === bot._id)) {
        if (dep.autoRedeploy === false) continue;
        if (!dep.lastCommit) { await update("deps", dep._id, { lastCommit: sha }); baselined++; continue; }
        if (dep.lastCommit === sha) continue;
        const proj = projOf(dep); if (!proj) continue;
        if (proj.desired === "stopped" || (proj.planEndsAt && proj.planEndsAt < Date.now())) continue; // catch up when running/renewed
        if (meta) { proj.repo = slug; proj.repoUrl = bot.repo; proj.branch = meta.branch || "main"; proj.installCmd = meta.installCmd || proj.installCmd; proj.startCmd = meta.startCmd || proj.startCmd; }
        proj.desired = "running"; engineDb.save();
        if (!E.enqueueDeploy(proj)) continue; // already queued/building; retry next check
        redeployed++;
        await update("deps", dep._id, { lastCommit: sha, lastAutoRedeployAt: new Date().toISOString(), status: "queued", error: "" });
        await recordTx(dep.user, 0, "auto-redeploy", "Auto redeploy: " + (dep.botName || bot.name) + " (" + dep.appName + ") — repo updated " + sha.slice(0, 7), { depId: dep._id, amount: 0 });
        console.log("auto-redeploy", dep.appName, slug, sha.slice(0, 7));
      }
    }
    autoRedeployState.lastCheckedAt = new Date().toISOString();
    autoRedeployState.lastResult = `checked ${checked} template(s), redeployed ${redeployed} bot(s)`;
    return { ok: 1, enabled: settings.autoRedeploy, checked, redeployed, baselined, lastCheckedAt: autoRedeployState.lastCheckedAt };
  } catch (e) {
    autoRedeployState.lastResult = "error: " + e.message;
    if (manual) throw e;
    return { ok: 0, error: e.message };
  } finally { autoRedeployState.checking = false; }
}
const botFields = async b => {
  if (!b.name || !b.repo || !(+b.cost >= 0)) throw new Error("Name, repo and cost required");
  if (!/github\.com\/[^/]+\/[^/]+/.test(b.repo)) throw new Error("Repo must be a GitHub URL");
  if (!okUrl(b.pic) || !okUrl(b.pairLink)) throw new Error("URLs must start with http(s)://");
  const repo = b.repo.replace(/\.git$/, "").replace(/\/$/, "");
  const meta = await fetchRepoMeta(repo);
  const autoRedeploy = !(b.autoRedeploy === false || b.autoRedeploy === "false" || b.autoRedeploy === "off");
  return { name: String(b.name).slice(0, 80), repo, pic: b.pic || "", cost: +b.cost, pairLink: b.pairLink || "", soon: false, autoRedeploy, ...meta };
};
app.post("/api/admin/bots", auth(true), wrap(async (req, res) => { const f = await botFields(req.body); f.lastCommit = await fetchLatestCommit(slugOf(f.repo), f.branch || "main") || ""; res.json(await create("bots", f)); }));
app.put("/api/admin/bots/:id", auth(true), wrap(async (req, res) => { const old = await getById("bots", req.params.id); if (!old) throw new Error("Bot not found"); const f = await botFields(req.body); f.lastCommit = old.repo === f.repo ? (old.lastCommit || "") : (await fetchLatestCommit(slugOf(f.repo), f.branch || "main") || ""); const b = await update("bots", req.params.id, f); res.json(b); }));
app.post("/api/admin/bots/:id/auto-redeploy", auth(true), wrap(async (req, res) => { const b = await update("bots", req.params.id, { autoRedeploy: req.body?.enabled !== false }); if (!b) throw new Error("Bot not found"); res.json({ ok: 1, autoRedeploy: b.autoRedeploy }); }));
app.post("/api/admin/auto-redeploy/check", auth(true), wrap(async (_, res) => res.json(await checkAutoRedeploy(true))));
app.delete("/api/admin/bots/:id", auth(true), wrap(async (req, res) => { await remove("bots", req.params.id); res.json({ ok: 1 }); }));
app.get("/api/admin/users", auth(true), wrap(async (req, res) => { const q=String(req.query.q||"").toLowerCase(); const list=(await all("users")).filter(u=>!q||[u.name,u.username,u.email,u.role].join(" ").toLowerCase().includes(q)); res.json(list.map(({ hash, ...u }) => ({...u,superAdmin:isSuper(u),banned:!!u.banned}))); }));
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
app.get("/api/bots/:id/env", auth(), wrap(async (req, res) => { const bot = await getById("bots", req.params.id); if (!bot) throw new Error("Bot not found"); res.json(bot.envVars && bot.envVars.length ? normEnv(bot.envVars) : normEnv(await fetchEnv(bot))); }));
app.post("/api/deploy", auth(), wrap(async (req, res) => {
  const bot = await getById("bots", req.body.botId); if (!bot) throw new Error("Bot not found");
  if (!slugOf(bot.repo)) throw new Error("Template repo is not a GitHub repo");
  const plan = (await siteSettings()).plans.find(x => x.coins === Math.trunc(+req.body.planCoins)) || { days: 35, coins: bot.cost };
  const charge = plan.coins;
  const rawEnv = req.body.env || {};
  if (!rawEnv.SESSION && !rawEnv.SESSION_ID) throw new Error("SESSION_ID is required — get it from the session generator");
  if (!rawEnv.OWNER_NUMBER) throw new Error("OWNER_NUMBER is required");
  const me = await getById("users", req.user._id);
  if (!me || (me.coins || 0) < charge) throw new Error("Not enough KSh balance — top up wallet first");
  await incCoins(req.user._id, -charge);
  const env = {}; for (const [k, v] of Object.entries(req.body.env || {})) if (/^[A-Za-z0-9_]+$/.test(k)) env[k] = String(v);
  if (env.SESSION_ID && !env.SESSION) env.SESSION = env.SESSION_ID;
  if (!env.SESSION && !env.SESSION_ID) throw new Error("SESSION_ID is required — get it from the session generator");
  env.DEVICE_MODE = env.DEVICE_MODE || "Android";
  if (!env.OWNER_NUMBER) throw new Error("OWNER_NUMBER is required");
  let appName = String(req.body.appName || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 32);
  if (appName && appName.length < 3) throw new Error("Bot instance name must be at least 3 characters");
  if (!appName) appName = ("adez-" + bot.name.toLowerCase().replace(/[^a-z0-9]/g, "")).slice(0, 22) + "-" + crypto.randomBytes(3).toString("hex");
  else if ((await all("deps")).some(d => d.appName === appName) || edb.projects.some(x => x.slug === appName)) appName = appName.slice(0, 26) + "-" + crypto.randomBytes(2).toString("hex");
  env.BOT_NAME = env.BOT_NAME || appName;
  const dep = await create("deps", { user: req.user._id, bot: bot._id, botName: bot.name, appName, pairLink: bot.pairLink, status: "queued", autoRedeploy: req.body.autoRedeploy !== false, lastCommit: bot.lastCommit || "", planDays: plan.days, planCoins: charge });
  if (charge > 0) await recordTx(req.user._id, -charge, "bot-deploy", "Bot deploy: " + bot.name + " (" + appName + ")", { depId: dep._id });
  try {
    const proj = createEngineProject(req.user, bot, dep, env, plan.days);
    const saved = await update("deps", dep._id, { engineProjectId: proj.id, slug: proj.slug, planEndsAt: proj.planEndsAt });
    if (!E.enqueueDeploy(proj)) throw new Error("Deploy already queued");
    res.json(depView(saved));
  } catch (e) { await incCoins(req.user._id, charge); if (charge > 0) await recordTx(req.user._id, charge, "refund", "Refund: bot deploy " + appName, { depId: dep._id }); await update("deps", dep._id, { status: "failed", refunded: true, error: e.message + " — KSh refunded." }); throw e; }
}));
app.get("/api/deployments", auth(), wrap(async (req, res) => { await syncDeps(); const deps = await all("deps"); res.json(deps.filter(d => d.user === req.user._id || req.user.role === "admin").map(depView)); }));
app.post("/api/deployments/:id/:action", auth(), wrap(async (req, res) => {
  const dep = await ownDep(req), proj = projOf(dep), action = req.params.action;
  if (action === "auto-redeploy") {
    const saved = await update("deps", dep._id, { autoRedeploy: req.body?.enabled !== false });
    return res.json(depView(saved));
  }
  if (action === "renew") {
    const plan = (await siteSettings()).plans.find(x => x.coins === Math.trunc(+req.body.planCoins));
    if (!plan) throw new Error("Choose a renewal duration");
    const me = await getById("users", req.user._id);
    if (!me || (me.coins || 0) < plan.coins) throw new Error("Not enough KSh balance — top up wallet first");
    await incCoins(req.user._id, -plan.coins);
    await recordTx(req.user._id, -plan.coins, "bot-renew", "Bot renew: " + (dep.botName||"Bot") + " (" + dep.appName + ", " + plan.days + " days)", { depId: dep._id });
    const base = Math.max(Date.now(), (proj && proj.planEndsAt) || dep.planEndsAt || 0);
    const ends = base + plan.days * 86400000;
    if (proj) { proj.planEndsAt = ends; proj.desired = "running"; engineDb.save(); }
    ensureEngineUser(req.user, Math.ceil((ends - Date.now()) / 86400000));
    const saved = await update("deps", dep._id, { planEndsAt: ends, planDays: (dep.planDays || 0) + plan.days, planCoins: (dep.planCoins || 0) + plan.coins, status: dep.status === "stopped" ? "stopped" : dep.status });
    return res.json(depView(saved));
  }
  if (!proj) throw new Error("Engine project not found for this bot");
  if (action === "stop") { proj.desired = "stopped"; E.stopService(proj.id); E.setStatus(proj, "stopped"); }
  else if (action === "start" || action === "restart") {
    proj.desired = "running"; engineDb.save();
    if (proj.dir && fs.existsSync(proj.dir)) { await E.startService(proj); E.setStatus(proj, "live"); }
    else E.enqueueDeploy(proj);
  }
  else if (action === "redeploy") { proj.desired = "running"; engineDb.save(); if (!E.enqueueDeploy(proj)) throw new Error("Deploy already queued/building"); const bot = await getById("bots", dep.bot).catch(() => null); if (bot?.lastCommit) await update("deps", dep._id, { lastCommit: bot.lastCommit }); }
  else throw new Error("Unknown action");
  engineDb.save(); res.json(depView(dep));
}));
app.delete("/api/deployments/:id", auth(), wrap(async (req, res) => {
  const dep = await ownDep(req), proj = projOf(dep);
  if (proj) { await E.removeProject(proj); edb.projects = edb.projects.filter(x => x.id !== proj.id); engineDb.save(); }
  await remove("deps", dep._id); res.json({ ok: 1 });
}));
app.get("/api/deployments/:id/logs", auth(), wrap(async (req, res) => {
  const dep = await ownDep(req), proj = projOf(dep);
  res.json({ lines: proj ? E.getLogs(proj) : [], status: depView(dep).status });
}));
const pendingRedeploys = new Map();
function queueRedeploy(proj) {
  proj.desired = "running"; engineDb.save();
  if (E.enqueueDeploy(proj)) return true;
  if (!pendingRedeploys.has(proj.id)) { // busy building: redeploy once current build finishes
    let tries = 0;
    const timer = setInterval(() => {
      if (++tries > 120 || !edb.projects.includes(proj) || proj.desired !== "running" || E.enqueueDeploy(proj)) {
        clearInterval(timer); pendingRedeploys.delete(proj.id);
      }
    }, 15000);
    if (timer.unref) timer.unref();
    pendingRedeploys.set(proj.id, timer);
  }
  return false;
}
app.get("/api/deployments/:id/env", auth(), wrap(async (req, res) => {
  const dep = await ownDep(req), proj = projOf(dep);
  const bot = dep.bot ? await getById("bots", dep.bot).catch(() => null) : null;
  const vars = ((proj && proj.env) || []).map(v => ({ key: v.key, hasValue: !!v.value })); // values never sent back
  res.json({ vars, botName: dep.botName || (bot && bot.name) || "", appName: dep.appName || "",
    pairLink: (bot && bot.pairLink) || dep.pairLink || "",
    hasSession: vars.some(v => (v.key === "SESSION" || v.key === "SESSION_ID") && v.hasValue) });
}));
app.post("/api/deployments/:id/session", auth(), wrap(async (req, res) => {
  const dep = await ownDep(req), proj = projOf(dep);
  if (!proj) throw new Error("Engine project not found for this bot");
  const session = String(req.body.sessionId || req.body.session || "").trim();
  if (!session) throw new Error("Paste the new Session ID first");
  if (session.length > 20000) throw new Error("Session ID is too long");
  // Delete the old session completely, then save the new one under both keys
  // (templates read SESSION or SESSION_ID — same as deploy/recovery).
  proj.env = (proj.env || []).filter(v => v.key !== "SESSION" && v.key !== "SESSION_ID");
  proj.env.unshift({ key: "SESSION_ID", value: session }, { key: "SESSION", value: session });
  engineDb.save();
  const queued = queueRedeploy(proj);
  await update("deps", dep._id, { status: "queued", error: "" }).catch(() => {});
  res.json({ ok: 1, redeployQueued: queued,
    note: queued ? "Old Session ID deleted, new Session ID saved — bot is redeploying."
                 : "Old Session ID deleted, new Session ID saved — bot will redeploy when the current build finishes." });
}));
app.put("/api/deployments/:id/env", auth(), wrap(async (req, res) => {
  const dep = await ownDep(req), proj = projOf(dep);
  if (!proj) throw new Error("Engine project not found for this bot");
  const old = new Map((proj.env || []).map(v => [v.key, v.value]));
  const del = new Set((Array.isArray(req.body.deleteKeys) ? req.body.deleteKeys : [])
    .filter(k => k !== "SESSION" && k !== "SESSION_ID"));
  const vars = Array.isArray(req.body.vars) ? req.body.vars : Object.entries(req.body.env || {}).map(([key, value]) => ({ key, value }));
  // Merge into existing env: blank = keep current, omitted vars stay,
  // only deleteKeys are removed, and the session is never dropped here.
  const merged = new Map(old);
  for (const v of vars) {
    if (!/^[A-Za-z0-9_]+$/.test(v.key || "") || del.has(v.key)) continue;
    if (v.value !== "" && v.value !== undefined) merged.set(v.key, String(v.value));
    else if (!merged.has(v.key)) merged.set(v.key, "");
  }
  for (const k of del) merged.delete(k);
  proj.env = [...merged.entries()].map(([key, value]) => ({ key, value }));
  engineDb.save();
  let queued = null;
  if (req.body.redeploy) queued = queueRedeploy(proj);
  res.json({ ok: 1, count: proj.env.length, redeployQueued: queued,
    note: req.body.redeploy ? (queued ? "Vars saved — bot is redeploying." : "Vars saved — bot will redeploy when the current build finishes.")
                             : "Restart or redeploy the bot to apply env changes." });
}));

async function couponClaims(c,users,pays){
  const byId=new Map(users.map(u=>[u._id,u])); const claims=[...(c.claims||[])];
  const seen=new Set(claims.map(x=>x.userId));
  for(const p of pays.filter(x=>x.type==="coupon"&&x.ref==="coupon-"+c.code)){
    if(seen.has(p.user))continue; const u=byId.get(p.user)||{};
    claims.push({userId:p.user,name:u.name||u.username||"User",username:u.username||"",email:u.email||"",coins:p.coins??c.coins,at:p.createdAt||""}); seen.add(p.user);
  }
  for(const id of (c.usedBy||[])){ if(seen.has(id))continue; const u=byId.get(id)||{};
    claims.push({userId:id,name:u.name||u.username||"User",username:u.username||"",email:u.email||"",coins:c.coins,at:""}); }
  return claims.sort((a,b)=>String(b.at||"").localeCompare(String(a.at||"")));
}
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
app.post("/api/pay/mpesa-code",auth(),wrap(async(req,res)=>{if(!(await siteSettings()).manualPayment)throw new Error("Manual payment is turned off");const code=String(req.body.code||"").trim().toUpperCase();const amountKsh=+req.body.amountKsh||0;const coins=amountKsh?creditCentsForKsh(amountKsh):Math.floor(+req.body.coins);if(!code||!(coins>=100))throw new Error("M-Pesa code and amount required (minimum KSh 1)");const amount=amountKsh||+(coins/100).toFixed(2);await create("pays",{user:req.user._id,ref:"mpesa-"+code,coins,amount,status:"pending-verification",type:"mpesa-code",title:"M-Pesa top-up ("+code+")"});res.json({ok:1,status:"pending-verification",coins,amountKsh:amount,note:"Admin will verify your M-Pesa code and credit "+fmtKsh(coins)+" to your wallet."});}));
app.get("/api/admin/pays",auth(true),wrap(async(req,res)=>res.json(await all("pays"))));
app.post("/api/admin/pays/:id/approve",auth(true),wrap(async(req,res)=>{const p=await getById("pays",req.params.id);if(!p||p.status==="success")throw new Error("Payment not pending");await incCoins(p.user,p.coins);res.json(await update("pays",p._id,{status:"success"}));}));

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
    ordersHandled:orders.filter(o=>o.status!=="failed").length,myOrders:mine.length,totalSpentCents,totalSpentKsh:+(totalSpentCents/100).toFixed(2),totalSpentUsd:+(totalSpentCents/100/USD_KSH).toFixed(2),balance:req.user.coins||0,balanceKsh:+((req.user.coins||0)/100).toFixed(2)});
}));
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
  const coins=await boostCoins(svc.rate,qty),balance=req.user.coins||0;
  res.json({service:svc.id,quantity:qty,min:svc.min,max:svc.max,coins,chargeCents:coins,chargeKsh:+(coins/100).toFixed(2),chargeUsd:+(coins/100/USD_KSH).toFixed(2),balance,balanceAfter:balance-coins,sufficient:balance>=coins,withinLimits:qty>=svc.min&&qty<=svc.max});
}));
app.get("/api/boosting/orders",auth(),wrap(async(req,res)=>res.json((await all("boostOrders")).filter(o=>o.user===req.user._id))));
app.post("/api/boosting/order",auth(),wrap(async(req,res)=>{
  const serviceId=String(req.body.service||"");let link=String(req.body.link||"").trim();const qty=Math.trunc(+req.body.quantity);
  if(link&&!/^https?:\/\//i.test(link)&&/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(link))link="https://"+link;
  if(!serviceId||!/^https?:\/\/\S+\.\S+/i.test(link)||!(qty>=1)) throw new Error("Service, valid link (https://…) and quantity required");
  const svc=(await boostServices()).find(x=>x.id===serviceId);
  if(!svc) throw new Error("Service not found — refresh services");
  if(qty<svc.min||qty>svc.max) throw new Error(`Quantity must be ${svc.min}–${svc.max} for this service`);
  const coins=await boostCoins(svc.rate,qty);
  const me=await getById("users",req.user._id);
  if(!me||(me.coins||0)<coins) throw new Error(`Not enough KSh balance — need ${fmtKsh(coins)}, top up wallet first`);
  await incCoins(req.user._id,-coins);
  const bcfg=await siteSettings();const order=await create("boostOrders",{user:req.user._id,service:svc.id,serviceName:svc.name,category:svc.category,quality:svc.quality,qualityLabel:svc.qualityLabel,qualityColor:svc.qualityColor,link,quantity:qty,rate:svc.rate,providerCurrency:bcfg.boostingCurrency,coinRate:bcfg.boostingCoinRate,coins,profitPercent:bcfg.boostingProfitPercent,markup:bcfg.boostingMarkup,status:"placing"});
  try{
    const params={action:"add",service:svc.id,link,quantity:String(qty)};
    if(req.body.comments)params.comments=String(req.body.comments).slice(0,2000);
    const j=await boostApi(params);
    const pid=j.order??j.id; if(!pid) throw new Error("Provider did not return an order id");
    const saved=await update("boostOrders",order._id,{providerOrder:String(pid),status:"pending"});
    await create("pays",{user:req.user._id,ref:"boost-"+saved._id.slice(0,8),coins:-coins,amount:+(coins/100).toFixed(2),status:"success",type:"boosting",title:"SMM Boost: "+svc.name,orderId:saved._id});
    res.json({...saved,balance:(me.coins||0)-coins});
  }catch(e){
    await incCoins(req.user._id,coins);
    await update("boostOrders",order._id,{status:"failed",refunded:true,error:e.message+" — KSh refunded."});
    await recordTx(req.user._id,0,"boosting","SMM Boost failed (refunded): "+svc.name,{status:"failed",orderId:order._id});
    throw new Error(e.message+" — KSh refunded.");
  }
}));
app.post("/api/boosting/orders/:id/status",auth(),wrap(async(req,res)=>{
  const o=await getById("boostOrders",req.params.id);
  if(!o||(o.user!==req.user._id&&req.user.role!=="admin")) throw new Error("Order not found");
  if(!o.providerOrder) return res.json(o);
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
app.get("/api/admin/boosting/balance",auth(true),wrap(async(req,res)=>res.json(await boostApi({action:"balance"}))));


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
  await update("pays",cur._id,{status:"processing"});await incCoins(cur.user,cur.coins);
  await update("pays",cur._id,{status:"success",mpesaReceipt:receipt||cur.mpesaReceipt||"",paidAt:new Date().toISOString()});return true}
 finally{darajaLocks.delete(p._id)}}
app.post("/api/pay/daraja/stk",auth(),wrap(async(req,res)=>{const x=await siteSettings();
 if(!darajaOk(x))throw new Error("Auto payment temporarily unavailable — use manual M-Pesa below.");
 const phone=normPhone(req.body.phone);if(!phone)throw new Error("Enter a valid M-Pesa number e.g. 0712345678");
 const amountKsh=Math.round(+req.body.amountKsh||0);const coins=creditCentsForKsh(amountKsh);
 if(!(amountKsh>=1&&coins>=100))throw new Error("Enter at least KSh 1");
 const ts=darajaStamp(),ref="ADEZ"+Date.now().toString(36).toUpperCase().slice(-8);
 const {ok,j}=await darajaPost(x,"/mpesa/stkpush/v1/processrequest",{BusinessShortCode:x.darajaShortcode,Password:darajaPw(x,ts),Timestamp:ts,TransactionType:x.darajaTxType,Amount:amountKsh,PartyA:phone,PartyB:x.darajaPartyB||x.darajaShortcode,PhoneNumber:phone,CallBackURL:baseOf(req)+"/api/pay/daraja/callback",AccountReference:ref,TransactionDesc:"ADEZCLOUD"});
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
initDb().then(async () => { await engineDb.init(); await seed(); E.boot(); setInterval(() => { E.enforce(); syncDeps().catch(() => {}); }, 60000);
  setTimeout(() => checkAutoRedeploy().catch(() => {}), 2 * 60000);
  setInterval(() => checkAutoRedeploy().catch(() => {}), AUTO_REDEPLOY_MINUTES * 60000);
  console.log("ADEZ HOST engine ready, db:", engineDb.mode(), "auto-redeploy every", AUTO_REDEPLOY_MINUTES, "min"); }).catch(e => console.error(e));
app.listen(PORT, () => console.log("ADEZCLOUD on :" + PORT));
