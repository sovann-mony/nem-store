// =====================================================================
// Nem Store — Cloudflare Worker (backend for the mini app and admin site)
//
// One file. Paste it into Cloudflare → Workers → your worker → Edit code.
//
// Bindings / settings (Worker → Settings):
//   DB            D1 database binding (required)  – tables are created automatically
//   BOT_TOKEN     Secret  – token from @BotFather (required for the mini app)
//   ADMIN_EMAIL   Text    – the email allowed to set the first admin password
//   TG_ADMIN_CHAT_ID  Text (optional) – chat for new-order alerts
//                     (otherwise Admin → Settings → Telegram chat id is used)
//
// Security model:
//   * Customers/dealers: every call carries Telegram initData, which is checked
//     against BOT_TOKEN, so we know exactly which Telegram user is calling.
//   * Admin: email + password (PBKDF2, salted) → random session token kept
//     hashed in D1, 30 days. Five wrong passwords lock that email for 15 minutes.
//   * Prices, dealer status and stock are always decided here, never by the phone.
// =====================================================================

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), shop_name TEXT NOT NULL DEFAULT 'ហាងណែម', shop_phone TEXT, khqr_image_url TEXT, khqr_account_name TEXT, delivery_fee REAL NOT NULL DEFAULT 0, dealer_min_qty INTEGER NOT NULL DEFAULT 0, admin_chat_id TEXT, updated_at TEXT, currency TEXT NOT NULL DEFAULT 'KHR', shop_url TEXT)`,
  `INSERT OR IGNORE INTO settings (id) VALUES (1)`,
  `CREATE TABLE IF NOT EXISTS products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT, image_url TEXT, price_retail REAL NOT NULL CHECK (price_retail >= 0), price_dealer REAL NOT NULL CHECK (price_dealer >= 0), stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0), low_stock_at INTEGER NOT NULL DEFAULT 10, has_spice INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), price_cost REAL NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS customers (tg_user_id INTEGER PRIMARY KEY, tg_username TEXT, name TEXT, phone TEXT, address TEXT, dealer_status TEXT NOT NULL DEFAULT 'none' CHECK (dealer_status IN ('none','pending','approved','rejected')), shop_name TEXT, shop_location TEXT, dealer_applied_at TEXT, dealer_decided_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), updated_at TEXT, is_admin INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS orders (order_no INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, tg_user_id INTEGER NOT NULL, price_type TEXT NOT NULL CHECK (price_type IN ('retail','dealer')), status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','confirmed','delivering','done','cancelled')), payment_method TEXT NOT NULL DEFAULT 'khqr', payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','submitted','paid')), slip_image_id TEXT, name TEXT NOT NULL, phone TEXT NOT NULL, address TEXT NOT NULL, note TEXT, subtotal REAL NOT NULL, delivery_fee REAL NOT NULL DEFAULT 0, total REAL NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), updated_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(status, created_at)`,
  `CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders(tg_user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS order_items (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, product_id INTEGER, name TEXT NOT NULL, spice TEXT CHECK (spice IN ('none','mild','hot')), qty INTEGER NOT NULL CHECK (qty > 0), unit_price REAL NOT NULL, line_total REAL NOT NULL, unit_cost REAL)`,
  `CREATE INDEX IF NOT EXISTS order_items_order_idx ON order_items(order_id)`,
  `CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('public','slip')), mime TEXT NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')))`,
  `CREATE TABLE IF NOT EXISTS admins (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')))`,
  `CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, admin_id INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS login_attempts (email TEXT NOT NULL, at INTEGER NOT NULL)`,
  // SAMPLE products, only when the shop has none. Change them in Admin → Products.
  `INSERT INTO products (name, description, price_retail, price_dealer, stock, has_spice, sort) SELECT * FROM (VALUES ('ណែមសាច់ជ្រូក','ណែមខ្ចប់ស្លឹកចេក ធ្វើស្រស់រៀងរាល់ថ្ងៃ',4000,3200,100,1,1), ('ណែមហឹរ','ណែមលាយម្ទេស សម្រាប់អ្នកចូលចិត្តហឹរ',4000,3200,100,1,2), ('ណែមត្រី','ណែមធ្វើពីត្រី',5000,4000,50,0,3)) WHERE NOT EXISTS (SELECT 1 FROM products)`,
];

const SPICE = { none: 'មិនហឹរ', mild: 'ហឹរតិច', hot: 'ហឹរខ្លាំង' };
const NEXT_OK = { new: ['confirmed', 'cancelled'], confirmed: ['delivering', 'cancelled'], delivering: ['done', 'cancelled'] };
const STATUS_MSG = {
  confirmed: '✅ ការបញ្ជាទិញ #{no} ត្រូវបានបញ្ជាក់ ហើយកំពុងរៀបចំ។',
  delivering: '🛵 ការបញ្ជាទិញ #{no} កំពុងដឹកជញ្ជូនមកកាន់អ្នក។',
  done: '🎉 ការបញ្ជាទិញ #{no} បានដឹកដល់ហើយ។ អរគុណដែលបានគាំទ្រ!',
  cancelled: '❌ ការបញ្ជាទិញ #{no} ត្រូវបានបោះបង់។ សូមទាក់ទងហាង បើមានសំណួរ។',
};
const MAX_IMAGE = 1.5 * 1024 * 1024; // D1 keeps each picture in one row (2 MB limit)
const SESSION_DAYS = 30;
const PBKDF2_ITER = 20000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, x-tg-init-data',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });
const fail = (msg, status = 400) => json({ error: msg }, status);
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// prices are whole riel
const money = (n) => Math.round(Number(n || 0)).toLocaleString('en-US') + '៛';
const r2 = (n) => Math.round(Number(n));
const DEFAULT_FLAVORS = [{ name: 'សាច់លាត', on: true }, { name: 'ស្លឹកកន្តួត', on: true }];
const flavorList = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.filter((f) => f && typeof f.name === 'string' && f.name.trim()).map((f) => ({ name: f.name.trim().slice(0, 40), on: !!f.on })) : []; } catch (e) { return []; } };
const MAX_PHOTOS = 8;
const photoList = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; } catch (e) { return []; } };
const cleanPhotos = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string' && /^https?:\/\//.test(x) && x.length <= 500).slice(0, MAX_PHOTOS) : null);
const imgIdOf = (u) => { const m = String(u || '').match(/\/img\/([A-Za-z0-9-]+)$/); return m ? m[1] : null; };
// delete uploaded pictures that no product (and not the KHQR) uses any more. Sizes of one product share pictures.
async function dropUnusedImages(DB, urls) {
  for (const id of [...new Set(urls.map(imgIdOf).filter(Boolean))]) {
    const like = `%/img/${id}%`;
    const used = await DB.prepare('SELECT 1 FROM products WHERE image_url LIKE ? OR images LIKE ? UNION SELECT 1 FROM settings WHERE khqr_image_url LIKE ? OR welcome_image_url LIKE ? LIMIT 1').bind(like, like, like, like).first();
    if (!used) await DB.prepare("DELETE FROM images WHERE id = ? AND kind = 'public'").bind(id).run();
  }
}
const fullName = (p) => (p.size ? `${p.name} · ${p.size}` : p.name);
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(msg));
}
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function pbkdf2(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITER }, key, 256));
}
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));

// ---------- Telegram ----------
async function verifyInitData(initData, botToken, maxAge = 86400) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const secret = await hmac(enc.encode('WebAppData'), botToken);
  const entries = [...params.entries()];
  const calc = async (es) => hex(await hmac(secret, es.map(([k, v]) => `${k}=${v}`).sort().join('\n')));
  let ok = safeEqual(await calc(entries), hash);
  if (!ok) ok = safeEqual(await calc(entries.filter(([k]) => k !== 'signature')), hash);
  if (!ok) return null;
  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Date.now() / 1000 - authDate > maxAge) return null;
  try { const u = JSON.parse(params.get('user') || 'null'); return u && u.id ? u : null; } catch { return null; }
}
async function tgSend(env, chatId, text, photo) {
  if (!env.BOT_TOKEN || !chatId) return false;
  try {
    let r;
    if (photo) {
      const fd = new FormData();
      fd.append('chat_id', String(chatId)); fd.append('caption', text); fd.append('parse_mode', 'HTML');
      fd.append('photo', new Blob([photo.bytes], { type: photo.mime }), 'slip.jpg');
      r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: 'POST', body: fd });
    } else {
      r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
      });
    }
    const j = await r.json().catch(() => null);
    if (!j?.ok) console.log('telegram send failed', j?.description);
    return !!j?.ok;
  } catch (e) { console.log('telegram error', String(e)); return false; }
}
async function tgApi(env, method, body) {
  if (!env.BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN missing' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    return (await r.json().catch(() => null)) || { ok: false, description: 'Telegram did not answer' };
  } catch (e) { return { ok: false, description: String(e) }; }
}
// secret Telegram sends back with every webhook call, so nobody else can post to it
const hookSecret = async (env) => (await sha256('nem-webhook:' + env.BOT_TOKEN)).slice(0, 48);

// Messages people send to the bot: /start (and /shop) answer with an Open shop button; /chatid tells a group its id
async function telegramWebhook(req, env) {
  if (!env.BOT_TOKEN || req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== await hookSecret(env)) return fail('Forbidden', 403);
  const u = await req.json().catch(() => null);
  const m = u && u.message; const text = (m && m.text || '').trim();
  if (!m || !text.startsWith('/')) return json({ ok: true });
  const cmd = text.split(/[\s@]/)[0].toLowerCase();
  const s = await env.DB.prepare('SELECT shop_name, shop_url, welcome_image_url FROM settings WHERE id = 1').first() || {};
  if (cmd === '/chatid') {
    await tgApi(env, 'sendMessage', { chat_id: m.chat.id, parse_mode: 'HTML', text: `🆔 Chat ID: <code>${m.chat.id}</code>\n\nចម្លងលេខនេះ ទៅដាក់ក្នុង Admin → ការកំណត់ → Telegram chat id\nCopy this into Admin → Settings → Telegram chat id` });
  } else if ((cmd === '/start' || cmd === '/shop') && m.chat.type === 'private' && s.shop_url) {
    const text = `🌿 សូមស្វាគមន៍មកកាន់ <b>${esc(s.shop_name || 'ហាងណែម')}</b>!\nចុចប៊ូតុងខាងក្រោម ដើម្បីមើលណែម តម្លៃ និងបញ្ជាទិញ។\n\nWelcome! Tap the button below to see our nem, prices and order.`;
    const reply_markup = { inline_keyboard: [[{ text: '🛒 បើកហាងណែម · Open shop', web_app: { url: s.shop_url } }]] };
    // welcome photo: the one chosen in Admin → Settings, else the shop logo next to the mini app
    const photo = s.welcome_image_url || new URL('bot-photo.jpg', s.shop_url).href;
    const r = await tgApi(env, 'sendPhoto', { chat_id: m.chat.id, photo, caption: text, parse_mode: 'HTML', reply_markup });
    if (!r.ok) { console.log('welcome photo failed', r.description); await tgApi(env, 'sendMessage', { chat_id: m.chat.id, parse_mode: 'HTML', text, reply_markup }); }
  }
  return json({ ok: true });
}

async function adminChat(env) {
  if (env.TG_ADMIN_CHAT_ID) return env.TG_ADMIN_CHAT_ID;
  const s = await env.DB.prepare('SELECT admin_chat_id FROM settings WHERE id = 1').first();
  return s?.admin_chat_id || null;
}

// ---------- images ----------
function readDataUrl(v) {
  const m = typeof v === 'string' && v.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (bytes.length > MAX_IMAGE) return { error: 'រូបភាពធំពេក សូមប្រើរូបតូចជាងនេះ' };
  return { bytes, mime: m[1] };
}

// ---------- schema (runs once per worker instance) ----------
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) schemaReady = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).then(() => upgrade(env)).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}
// Databases made before riel: add the new columns and turn dollar amounts into riel once (1 USD = 4,000៛)
async function upgrade(env) {
  const DB = env.DB;
  const cols = (await DB.prepare('PRAGMA table_info(settings)').all()).results.map((c) => c.name);
  const add = async (sql) => { try { await DB.prepare(sql).run(); } catch (e) { if (!/duplicate column/i.test(String(e))) throw e; } };
  if (!cols.includes('shop_url')) await add('ALTER TABLE settings ADD COLUMN shop_url TEXT');
  // photo sent with the /start welcome (empty = the shop logo)
  if (!cols.includes('welcome_image_url')) await add('ALTER TABLE settings ADD COLUMN welcome_image_url TEXT');
  // nem types customers choose from (same price, shared stock); the admin turns each on or off
  // payment methods: KHQR (pay first) and cash on delivery
  if (!cols.includes('pay_khqr')) await add('ALTER TABLE settings ADD COLUMN pay_khqr INTEGER NOT NULL DEFAULT 1');
  if (!cols.includes('pay_cod')) await add('ALTER TABLE settings ADD COLUMN pay_cod INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('cod_dealer')) await add('ALTER TABLE settings ADD COLUMN cod_dealer INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('flavors')) await add(`ALTER TABLE settings ADD COLUMN flavors TEXT NOT NULL DEFAULT '${JSON.stringify(DEFAULT_FLAVORS)}'`);
  if (!cols.includes('currency')) await add("ALTER TABLE settings ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD'");
  const ccols = (await DB.prepare('PRAGMA table_info(customers)').all()).results.map((c) => c.name);
  if (!ccols.includes('is_admin')) await add('ALTER TABLE customers ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
  const pcols = (await DB.prepare('PRAGMA table_info(products)').all()).results.map((c) => c.name);
  if (!pcols.includes('price_cost')) await add('ALTER TABLE products ADD COLUMN price_cost REAL NOT NULL DEFAULT 0');
  // product family: category (ណែម, សង្វាក់ ...), size label (តូច, 250 ក្រាម ...) and selling unit (ចង្កោម, ប្រអប់, គីឡូ ...)
  if (!pcols.includes('category')) await add("ALTER TABLE products ADD COLUMN category TEXT NOT NULL DEFAULT ''");
  if (!pcols.includes('size')) await add("ALTER TABLE products ADD COLUMN size TEXT NOT NULL DEFAULT ''");
  if (!pcols.includes('unit')) await add("ALTER TABLE products ADD COLUMN unit TEXT NOT NULL DEFAULT ''");
  // extra photos for the product gallery, a JSON list of picture links (the main photo stays in image_url)
  if (!pcols.includes('images')) await add("ALTER TABLE products ADD COLUMN images TEXT NOT NULL DEFAULT '[]'");
  if (!pcols.includes('has_flavor')) await add('ALTER TABLE products ADD COLUMN has_flavor INTEGER NOT NULL DEFAULT 0');
  const icols = (await DB.prepare('PRAGMA table_info(order_items)').all()).results.map((c) => c.name);
  if (!icols.includes('flavor')) await add('ALTER TABLE order_items ADD COLUMN flavor TEXT');
  if (!icols.includes('unit_cost')) await add('ALTER TABLE order_items ADD COLUMN unit_cost REAL');
  const s = await DB.prepare('SELECT currency FROM settings WHERE id = 1').first();
  if (!s || s.currency !== 'USD') return;
  // every statement re-checks the flag, so two requests at once can't convert twice
  const R = 4000, still = "(SELECT currency FROM settings WHERE id = 1) = 'USD'";
  await DB.batch([
    DB.prepare(`UPDATE products SET price_retail = ROUND(price_retail * ${R} / 100) * 100, price_dealer = ROUND(price_dealer * ${R} / 100) * 100 WHERE ${still}`),
    DB.prepare(`UPDATE orders SET subtotal = ROUND(subtotal * ${R}), delivery_fee = ROUND(delivery_fee * ${R}), total = ROUND(total * ${R}) WHERE ${still}`),
    DB.prepare(`UPDATE order_items SET unit_price = ROUND(unit_price * ${R}), line_total = ROUND(line_total * ${R}) WHERE ${still}`),
    DB.prepare(`UPDATE settings SET delivery_fee = ROUND(delivery_fee * ${R} / 100) * 100, currency = 'KHR' WHERE id = 1 AND currency = 'USD'`),
  ]);
}

// =====================================================================
export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    try {
      if (!env.DB) return fail('Worker is missing its D1 binding named DB.', 500);
      await ensureSchema(env);
      if (url.pathname === '/' ) return json({ ok: true, app: 'Nem Store API' });
      if (req.method === 'GET' && url.pathname.startsWith('/img/')) return serveImage(env, url.pathname.slice(5));
      if (req.method === 'POST' && url.pathname === '/api/tg') return await shop(req, env, url);
      if (req.method === 'POST' && url.pathname === '/tg/webhook') return await telegramWebhook(req, env);
      if (url.pathname.startsWith('/api/admin/')) return await admin(req, env, url);
      return fail('Not found', 404);
    } catch (e) {
      console.log('error', String(e?.stack || e));
      return fail('មានបញ្ហា សូមព្យាយាមម្តងទៀត', 500);
    }
  },
};

async function serveImage(env, id) {
  const row = await env.DB.prepare("SELECT mime, data FROM images WHERE id = ? AND kind = 'public'").bind(id).first();
  if (!row) return new Response('Not found', { status: 404, headers: CORS });
  return new Response(new Uint8Array(row.data), { headers: { ...CORS, 'Content-Type': row.mime, 'Cache-Control': 'public, max-age=31536000, immutable' } });
}

// =====================================================================
// SHOP — Telegram mini app (customers & dealers)
// =====================================================================
async function shop(req, env, url) {
  if (!env.BOT_TOKEN) return fail('Server is not configured (BOT_TOKEN missing).', 500);
  let body; try { body = await req.json(); } catch { return fail('Bad request'); }
  const user = await verifyInitData(str(body.initData, 4096), env.BOT_TOKEN);
  if (!user) return fail('សូមបើក App តាម Telegram bot។', 401);
  const uid = user.id;
  const DB = env.DB;

  const settings = async () => DB.prepare('SELECT * FROM settings WHERE id = 1').first();
  const ensureCustomer = async () => {
    let c = await DB.prepare('SELECT * FROM customers WHERE tg_user_id = ?').bind(uid).first();
    if (c) {
      if ((user.username || null) !== c.tg_username) await DB.prepare('UPDATE customers SET tg_username = ? WHERE tg_user_id = ?').bind(user.username || null, uid).run();
      return c;
    }
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ').slice(0, 100) || null;
    await DB.prepare('INSERT OR IGNORE INTO customers (tg_user_id, tg_username, name) VALUES (?, ?, ?)').bind(uid, user.username || null, name).run();
    return DB.prepare('SELECT * FROM customers WHERE tg_user_id = ?').bind(uid).first();
  };
  const pubSettings = (s) => ({ shop_name: s.shop_name, shop_phone: s.shop_phone, khqr_image_url: s.khqr_image_url, khqr_account_name: s.khqr_account_name, delivery_fee: Number(s.delivery_fee || 0), dealer_min_qty: Number(s.dealer_min_qty || 0), pay_khqr: s.pay_khqr !== 0, pay_cod: !!s.pay_cod, cod_dealer: !!s.cod_dealer });
  const pubCustomer = (c) => ({ name: c.name, phone: c.phone, address: c.address, dealer_status: c.dealer_status, shop_name: c.shop_name, shop_location: c.shop_location, tg_username: c.tg_username, is_admin: !!c.is_admin });
  const who = `${user.username ? ` (@${esc(user.username)})` : ''}`;
  const action = str(body.action, 40);

  if (action === 'me') {
    const c = await ensureCustomer();
    return json({ customer: pubCustomer(c), settings: pubSettings(await settings()) });
  }

  if (action === 'catalog') {
    const c = await ensureCustomer();
    const dealer = c.dealer_status === 'approved';
    const { results } = await DB.prepare('SELECT id, name, category, size, unit, description, image_url, images, price_retail, price_dealer, stock, has_spice, has_flavor FROM products WHERE active = 1 ORDER BY sort, id').all();
    const fl = await DB.prepare('SELECT flavors FROM settings WHERE id = 1').first();
    return json({
      dealer, flavors: flavorList(fl && fl.flavors).filter((f) => f.on).map((f) => f.name),
      products: results.map((p) => ({ id: p.id, name: p.name, category: p.category || '', size: p.size || '', unit: p.unit || '', description: p.description, image_url: p.image_url, images: photoList(p.images), has_spice: !!p.has_spice, has_flavor: !!p.has_flavor, stock: p.stock, price: Number(dealer ? p.price_dealer : p.price_retail), price_retail: Number(p.price_retail) })),
    });
  }

  if (action === 'save_profile') {
    await ensureCustomer();
    await DB.prepare('UPDATE customers SET name = ?, phone = ?, address = ?, updated_at = ? WHERE tg_user_id = ?')
      .bind(str(body.name, 100) || null, str(body.phone, 40) || null, str(body.address, 300) || null, nowIso(), uid).run();
    return json({ customer: pubCustomer(await ensureCustomer()) });
  }

  if (action === 'apply_dealer') {
    const c = await ensureCustomer();
    if (c.dealer_status === 'approved') return json({ customer: pubCustomer(c) });
    const shop_name = str(body.shop_name, 100), shop_location = str(body.shop_location, 200), name = str(body.name, 100), phone = str(body.phone, 40);
    if (!shop_name || !shop_location || !name || !phone) return fail('សូមបំពេញព័ត៌មានទាំងអស់។');
    await DB.prepare("UPDATE customers SET shop_name = ?, shop_location = ?, name = ?, phone = ?, dealer_status = 'pending', dealer_applied_at = ?, updated_at = ? WHERE tg_user_id = ?")
      .bind(shop_name, shop_location, name, phone, nowIso(), nowIso(), uid).run();
    await tgSend(env, await adminChat(env), [`🤝 <b>សំណើធ្វើ Dealer ថ្មី</b>`, ``, `🏪 ហាង: <b>${esc(shop_name)}</b>`, `👤 ម្ចាស់: ${esc(name)}${who}`, `📞 ${esc(phone)}`, `📍 ${esc(shop_location)}`, ``, `អនុម័តនៅក្នុងគេហទំព័រ Admin → Dealer`].join('\n'));
    return json({ customer: pubCustomer(await ensureCustomer()) });
  }

  if (action === 'place_order') {
    const c = await ensureCustomer();
    const s = await settings();
    const dealer = c.dealer_status === 'approved';
    const name = str(body.name, 100), phone = str(body.phone, 40), address = str(body.address, 300), note = str(body.note, 500);
    if (!name || !phone || !address) return fail('សូមបំពេញ ឈ្មោះ លេខទូរស័ព្ទ និងអាសយដ្ឋាន');
    // which ways to pay this customer may use; KHQR stays open when it is the only way left
    const codOk = !!s.pay_cod && (!dealer || !!s.cod_dealer);
    const khqrOk = s.pay_khqr !== 0 || !codOk;
    const method = body.payment_method === 'cod' ? 'cod' : 'khqr';
    if (method === 'cod' && !codOk) return fail('ហាងមិនទទួលការបង់ពេលទទួលទំនិញទេ សូមបង់តាម KHQR');
    if (method === 'khqr' && !khqrOk) return fail('សូមរើស «បង់ពេលទទួលទំនិញ»');
    const slip = method === 'khqr' ? readDataUrl(body.slip) : null;
    if (method === 'khqr' && !slip) return fail('សូមភ្ជាប់រូបបង្កាន់ដៃបង់ប្រាក់');
    if (slip && slip.error) return fail(slip.error);
    const raw = Array.isArray(body.items) ? body.items.slice(0, 50) : [];
    if (!raw.length) return fail('កន្ត្រកទទេ');

    // merge same product+spice lines, validate
    const lines = [];
    for (const i of raw) {
      const pid = Number(i.product_id), qty = Math.floor(Number(i.qty));
      const spice = ['none', 'mild', 'hot'].includes(i.spice) ? i.spice : null;
      const flavor = typeof i.flavor === 'string' ? i.flavor.trim().slice(0, 40) : null;
      if (!Number.isInteger(pid) || !(qty >= 1 && qty <= 10000)) return fail('ចំនួនមិនត្រឹមត្រូវ');
      lines.push({ pid, qty, spice, flavor });
    }
    const flavorsOn = flavorList(s.flavors).filter((f) => f.on).map((f) => f.name);
    const ids = [...new Set(lines.map((l) => l.pid))];
    const { results: prods } = await DB.prepare(`SELECT * FROM products WHERE active = 1 AND id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
    const byId = Object.fromEntries(prods.map((p) => [p.id, p]));
    const need = {};
    for (const l of lines) {
      const p = byId[l.pid];
      if (!p) return fail('មានផលិតផលខ្លះលែងលក់ហើយ សូមពិនិត្យកន្ត្រកម្តងទៀត');
      if (p.has_flavor && flavorsOn.length) {
        if (!l.flavor) l.flavor = flavorsOn[0];
        else if (!flavorsOn.includes(l.flavor)) return fail(`${fullName(p)}: ប្រភេទ «${l.flavor}» អស់ហើយថ្ងៃនេះ សូមប្តូរនៅក្នុងកន្ត្រក`);
      } else l.flavor = null;
      need[l.pid] = (need[l.pid] || 0) + l.qty;
    }
    for (const [pid, q] of Object.entries(need)) {
      if (byId[pid].stock < q) return fail(`ស្តុកមិនគ្រប់គ្រាន់សម្រាប់ ${fullName(byId[pid])} (នៅសល់ ${byId[pid].stock})`);
    }
    const pieces = lines.reduce((a, l) => a + l.qty, 0);
    if (dealer && Number(s.dealer_min_qty) > 0 && pieces < Number(s.dealer_min_qty)) return fail(`Dealer ត្រូវទិញយ៉ាងតិច ${s.dealer_min_qty} ដុំ`);

    const priced = lines.map((l) => {
      const p = byId[l.pid]; const unit = r2(dealer ? p.price_dealer : p.price_retail);
      return { ...l, name: fullName(p), spice: p.has_spice ? l.spice : null, unit, total: r2(unit * l.qty), cost: r2(p.price_cost || 0) };
    });
    const subtotal = r2(priced.reduce((a, l) => a + l.total, 0));
    const fee = r2(s.delivery_fee || 0);
    const total = r2(subtotal + fee);
    const orderId = crypto.randomUUID(), slipId = crypto.randomUUID(), now = nowIso();

    // one transaction: picture, order, stock, lines. stock has CHECK (stock >= 0),
    // so if someone else bought the last pieces a moment ago, everything rolls back.
    const stmts = [
      ...(slip ? [DB.prepare("INSERT INTO images (id, kind, mime, data) VALUES (?, 'slip', ?, ?)").bind(slipId, slip.mime, slip.bytes)] : []),
      DB.prepare("INSERT INTO orders (id, tg_user_id, price_type, payment_method, payment_status, slip_image_id, name, phone, address, note, subtotal, delivery_fee, total, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(orderId, uid, dealer ? 'dealer' : 'retail', method, slip ? 'submitted' : 'unpaid', slip ? slipId : null, name, phone, address, note || null, subtotal, fee, total, now, now),
      ...Object.entries(need).map(([pid, q]) => DB.prepare('UPDATE products SET stock = stock - ? WHERE id = ?').bind(q, Number(pid))),
      ...priced.map((l) => DB.prepare('INSERT INTO order_items (order_id, product_id, name, spice, flavor, qty, unit_price, line_total, unit_cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(orderId, l.pid, l.name, l.spice, l.flavor, l.qty, l.unit, l.total, l.cost)),
      DB.prepare('UPDATE customers SET name = ?, phone = ?, address = ?, updated_at = ? WHERE tg_user_id = ?').bind(name, phone, address, now, uid),
    ];
    try { await DB.batch(stmts); }
    catch (e) {
      console.log('order batch failed', String(e));
      return fail(String(e).includes('CHECK') ? 'ស្តុកទើបតែប្រែប្រួល សូមពិនិត្យកន្ត្រកម្តងទៀត' : 'បញ្ជាទិញមិនបាន សូមព្យាយាមម្តងទៀត');
    }
    const o = await DB.prepare('SELECT order_no FROM orders WHERE id = ?').bind(orderId).first();
    const msg = [
      `🛒 <b>ការបញ្ជាទិញថ្មី #${o.order_no}</b>${dealer ? ' · 🤝 Dealer' : ''}`, ``,
      ...priced.map((l) => `• ${esc(l.name)}${l.flavor || l.spice ? ` (${[l.flavor && esc(l.flavor), l.spice && SPICE[l.spice]].filter(Boolean).join(', ')})` : ''} × ${l.qty} = ${money(l.total)}`), ``,
      slip ? `💵 សរុប: <b>${money(total)}</b> · 🧾 បានផ្ញើបង្កាន់ដៃ សូមពិនិត្យ` : `💵 <b>បង់ពេលទទួល (COD)</b> · ត្រូវប្រមូល <b>${money(total)}</b>`,
      `👤 ${esc(name)}${who}`, `📞 ${esc(phone)}`, `📍 ${esc(address)}`, ...(note ? [`📝 ${esc(note)}`] : []),
    ].join('\n');
    const chat = await adminChat(env);
    if (!slip) await tgSend(env, chat, msg);
    else if (msg.length <= 1000) await tgSend(env, chat, msg, slip);
    else { await tgSend(env, chat, `🧾 បង្កាន់ដៃ #${o.order_no}`, slip); await tgSend(env, chat, msg); }
    return json({ order: { id: orderId, order_no: o.order_no, total, payment_method: method }, slip_ok: true });
  }

  if (action === 'my_orders') {
    const { results: orders } = await DB.prepare('SELECT id, order_no, status, payment_method, payment_status, price_type, total, subtotal, delivery_fee, created_at, address FROM orders WHERE tg_user_id = ? ORDER BY order_no DESC LIMIT 30').bind(uid).all();
    await attachItems(DB, orders);
    return json({ orders });
  }

  if (action === 'upload_slip') {
    const img = readDataUrl(body.image);
    if (!img) return fail('រូបភាពមិនត្រឹមត្រូវ');
    if (img.error) return fail(img.error);
    const o = await DB.prepare('SELECT id, order_no, tg_user_id, status, payment_status, total, name, slip_image_id FROM orders WHERE id = ?').bind(str(body.order_id, 60)).first();
    if (!o || Number(o.tg_user_id) !== uid) return fail('រកមិនឃើញការបញ្ជាទិញ', 404);
    if (o.status === 'cancelled') return fail('ការបញ្ជាទិញនេះត្រូវបានបោះបង់');
    if (o.payment_status === 'paid') return fail('បានបង់រួចហើយ');
    const slipId = crypto.randomUUID();
    await DB.batch([
      DB.prepare("INSERT INTO images (id, kind, mime, data) VALUES (?, 'slip', ?, ?)").bind(slipId, img.mime, img.bytes),
      DB.prepare("UPDATE orders SET slip_image_id = ?, payment_status = 'submitted', updated_at = ? WHERE id = ?").bind(slipId, nowIso(), o.id),
      ...(o.slip_image_id ? [DB.prepare('DELETE FROM images WHERE id = ?').bind(o.slip_image_id)] : []),
    ]);
    await tgSend(env, await adminChat(env), `🧾 <b>បង្កាន់ដៃបង់ប្រាក់ #${o.order_no}</b>\n👤 ${esc(o.name)} · ${money(o.total)}\nពិនិត្យ ហើយចុច "បានបង់" នៅក្នុងគេហទំព័រ Admin`, img);
    return json({ ok: true });
  }

  return fail('Unknown action');
}

async function attachItems(DB, orders) {
  if (!orders.length) return;
  const ids = orders.map((o) => o.id);
  const items = [];
  for (let i = 0; i < ids.length; i += 90) { // stay under D1's bound-parameter limit
    const chunk = ids.slice(i, i + 90);
    const { results } = await DB.prepare(`SELECT order_id, product_id, name, spice, flavor, qty, unit_price, line_total, unit_cost FROM order_items WHERE order_id IN (${chunk.map(() => '?').join(',')}) ORDER BY id`).bind(...chunk).all();
    items.push(...results);
  }
  const by = {};
  for (const it of items) (by[it.order_id] ||= []).push(it);
  for (const o of orders) o.order_items = by[o.id] || [];
}

// =====================================================================
// ADMIN — website
// =====================================================================
async function admin(req, env, url) {
  const DB = env.DB;
  const path = url.pathname.replace(/^\/api\/admin\//, '');
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};

  // ---- first-time password (only for ADMIN_EMAIL, only once) ----
  if (path === 'setup' && req.method === 'POST') {
    const email = str(body.email, 200).toLowerCase(), password = typeof body.password === 'string' ? body.password : '';
    if (!env.ADMIN_EMAIL) return fail('ADMIN_EMAIL មិនទាន់កំណត់ក្នុង Worker settings');
    if (email !== String(env.ADMIN_EMAIL).trim().toLowerCase()) return fail('អ៊ីមែលនេះមិនមែនជា Admin ទេ', 403);
    if (password.length < 8) return fail('ពាក្យសម្ងាត់ត្រូវមានយ៉ាងតិច ៨ តួ');
    const exists = await DB.prepare('SELECT 1 FROM admins WHERE email = ?').bind(email).first();
    if (exists) return fail('បានកំណត់ពាក្យសម្ងាត់រួចហើយ សូមចូលធម្មតា', 409);
    const salt = randomHex(16);
    await DB.prepare('INSERT INTO admins (email, pw_hash, pw_salt) VALUES (?, ?, ?)').bind(email, await pbkdf2(password, salt), salt).run();
    return json(await newSession(DB, (await DB.prepare('SELECT id FROM admins WHERE email = ?').bind(email).first()).id, email));
  }

  // ---- sign in ----
  if (path === 'login' && req.method === 'POST') {
    const email = str(body.email, 200).toLowerCase(), password = typeof body.password === 'string' ? body.password : '';
    const since = Date.now() - 15 * 60 * 1000;
    const tries = await DB.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE email = ? AND at > ?').bind(email, since).first();
    if (tries.n >= 5) return fail('ព្យាយាមខុសច្រើនដងពេក សូមរង់ចាំ ១៥ នាទី', 429);
    const a = await DB.prepare('SELECT * FROM admins WHERE email = ?').bind(email).first();
    if (!a || !safeEqual(await pbkdf2(password, a.pw_salt), a.pw_hash)) {
      await DB.batch([
        DB.prepare('INSERT INTO login_attempts (email, at) VALUES (?, ?)').bind(email, Date.now()),
        DB.prepare('DELETE FROM login_attempts WHERE at < ?').bind(since),
      ]);
      return fail('អ៊ីមែល ឬពាក្យសម្ងាត់មិនត្រឹមត្រូវ', 401);
    }
    await DB.prepare('DELETE FROM login_attempts WHERE email = ?').bind(email).run();
    return json(await newSession(DB, a.id, a.email));
  }

  // ---- everything below needs a signed-in admin ----
  // Either a website session (email + password), or the mini app: Telegram's signed data
  // for an account the owner has made admin (customers.is_admin = 1).
  const tgInit = req.headers.get('x-tg-init-data');
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  let sess;
  if (tgInit) {
    const u = env.BOT_TOKEN ? await verifyInitData(str(tgInit, 4096), env.BOT_TOKEN) : null;
    const c = u && await DB.prepare('SELECT tg_user_id, tg_username, name, is_admin FROM customers WHERE tg_user_id = ?').bind(u.id).first();
    if (!c || !c.is_admin) return fail('គណនី Telegram នេះមិនមែនជា Admin ទេ', 403);
    sess = { admin_id: null, tg_user_id: c.tg_user_id, email: c.tg_username ? '@' + c.tg_username : (c.name || 'Telegram'), via: 'telegram' };
  } else {
    if (!token) return fail('សូមចូលជា Admin', 401);
    sess = await DB.prepare('SELECT s.admin_id, a.email FROM sessions s JOIN admins a ON a.id = s.admin_id WHERE s.token_hash = ? AND s.expires_at > ?').bind(await sha256(token), Date.now()).first();
    if (!sess) return fail('សូមចូលជា Admin ម្តងទៀត', 401);
  }

  if (path === 'me') return json({ email: sess.email, via: sess.via || 'password' });
  if (path === 'logout') { if (token) await DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run(); return json({ ok: true }); }

  if (path === 'password' && req.method === 'POST') {
    if (!sess.admin_id) return fail('សូមប្តូរពាក្យសម្ងាត់ពីគេហទំព័រ', 400);
    const a = await DB.prepare('SELECT * FROM admins WHERE id = ?').bind(sess.admin_id).first();
    if (!safeEqual(await pbkdf2(String(body.old || ''), a.pw_salt), a.pw_hash)) return fail('ពាក្យសម្ងាត់ចាស់មិនត្រឹមត្រូវ', 403);
    if (String(body.new || '').length < 8) return fail('ពាក្យសម្ងាត់ថ្មីត្រូវមានយ៉ាងតិច ៨ តួ');
    const salt = randomHex(16);
    await DB.batch([
      DB.prepare('UPDATE admins SET pw_hash = ?, pw_salt = ? WHERE id = ?').bind(await pbkdf2(String(body.new), salt), salt, a.id),
      DB.prepare('DELETE FROM sessions WHERE admin_id = ? AND token_hash <> ?').bind(a.id, await sha256(token)),
    ]);
    return json({ ok: true });
  }

  if (path === 'stats') {
    const days = url.searchParams.get('days') === '30' ? 30 : 7;
    const D = "date(created_at, '+7 hours')", NOW = "date('now', '+7 hours')";
    const MON = "strftime('%Y-%m', created_at, '+7 hours') = strftime('%Y-%m', 'now', '+7 hours')";
    const LIVE = "status <> 'cancelled'";
    const one = (sql) => DB.prepare(sql).first();
    const codUnpaid = await one("SELECT COUNT(*) v, COALESCE(SUM(total),0) t FROM orders WHERE payment_method = 'cod' AND payment_status <> 'paid' AND status <> 'cancelled'");
    const [today, yest, month, lastMtd, pay, n, act, slips, pend, newCust, custs, dealers] = await Promise.all([
      one(`SELECT COALESCE(SUM(total),0) v, COUNT(*) c FROM orders WHERE ${LIVE} AND ${D} = ${NOW}`),
      one(`SELECT COALESCE(SUM(total),0) v, COUNT(*) c FROM orders WHERE ${LIVE} AND ${D} = date('now', '+7 hours', '-1 day')`),
      one(`SELECT COALESCE(SUM(total),0) v, COUNT(*) c FROM orders WHERE ${LIVE} AND ${MON}`),
      // last month, from its 1st up to the same day of the month, for a fair comparison
      one(`SELECT COALESCE(SUM(total),0) v FROM orders WHERE ${LIVE} AND ${D} >= date('now', '+7 hours', 'start of month', '-1 month') AND ${D} <= date('now', '+7 hours', '-1 month')`),
      one(`SELECT COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN total END),0) paid, COALESCE(SUM(CASE WHEN payment_status = 'submitted' THEN total END),0) waiting, COALESCE(SUM(CASE WHEN payment_status = 'unpaid' THEN total END),0) unpaid FROM orders WHERE ${LIVE} AND ${MON}`),
      one(`SELECT COUNT(*) v FROM orders WHERE status = 'new'`),
      one(`SELECT COUNT(*) v FROM orders WHERE status IN ('confirmed','delivering')`),
      one(`SELECT COUNT(*) v FROM orders WHERE payment_status = 'submitted' AND ${LIVE}`),
      one(`SELECT COUNT(*) v FROM customers WHERE dealer_status = 'pending'`),
      one(`SELECT COUNT(*) v FROM customers WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-7 days')`),
      one(`SELECT COUNT(*) v FROM customers`),
      one(`SELECT COUNT(*) v FROM customers WHERE dealer_status = 'approved'`),
    ]);
    const { results: rows } = await DB.prepare(`SELECT ${D} d, SUM(CASE WHEN payment_status = 'paid' THEN total ELSE 0 END) paid, SUM(CASE WHEN payment_status <> 'paid' THEN total ELSE 0 END) other, COUNT(*) c FROM orders WHERE ${LIVE} AND ${D} >= date('now', '+7 hours', '-${days - 1} days') GROUP BY d`).all();
    const byDay = Object.fromEntries(rows.map((r) => [r.d, r]));
    const chart = [...Array(days)].map((_, i) => {
      const d = new Date(Date.now() + 7 * 3600e3 - (days - 1 - i) * 864e5).toISOString().slice(0, 10); const r = byDay[d] || {};
      return { day: d, paid: r2(r.paid || 0), other: r2(r.other || 0), orders: r.c || 0 };
    });
    // profit = what items sold for − what they cost from the supplier (delivery fees not counted)
    const OD = "date(o.created_at, '+7 hours')", PROFIT = "SUM(i.line_total - i.qty * COALESCE(i.unit_cost, p.price_cost, 0))";
    const FROM = "FROM order_items i JOIN orders o ON o.id = i.order_id LEFT JOIN products p ON p.id = i.product_id WHERE o.status <> 'cancelled'";
    const OMON = "strftime('%Y-%m', o.created_at, '+7 hours') = strftime('%Y-%m', 'now', '+7 hours')";
    const [pToday, pMonth, pLast, iMonth] = await Promise.all([
      one(`SELECT COALESCE(${PROFIT},0) v ${FROM} AND ${OD} = ${NOW}`),
      one(`SELECT COALESCE(${PROFIT},0) v ${FROM} AND ${OMON}`),
      one(`SELECT COALESCE(${PROFIT},0) v ${FROM} AND ${OD} >= date('now', '+7 hours', 'start of month', '-1 month') AND ${OD} <= date('now', '+7 hours', '-1 month')`),
      one(`SELECT COALESCE(SUM(i.line_total),0) v ${FROM} AND ${OMON}`),
    ]);
    const { results: prow } = await DB.prepare(`SELECT ${OD} d, ${PROFIT} profit, SUM(i.line_total) sales ${FROM} AND ${OD} >= date('now', '+7 hours', '-${days - 1} days') GROUP BY d`).all();
    const pByDay = Object.fromEntries(prow.map((r) => [r.d, r]));
    chart.forEach((c) => { const r = pByDay[c.day] || {}; c.profit = r2(r.profit || 0); c.item_sales = r2(r.sales || 0); });
    const { results: top } = await DB.prepare(`SELECT i.name, SUM(i.qty) qty, SUM(i.line_total) total, ${PROFIT} profit ${FROM} AND ${OMON} GROUP BY i.name ORDER BY total DESC LIMIT 5`).all();
    const noCost = await one("SELECT COUNT(*) v FROM products WHERE active = 1 AND (price_cost IS NULL OR price_cost <= 0)");
    const { results: split } = await DB.prepare(`SELECT price_type t, COALESCE(SUM(total),0) v, COUNT(*) c FROM orders WHERE ${LIVE} AND ${MON} GROUP BY price_type`).all();
    const ch = (t) => { const r = split.find((x) => x.t === t) || {}; return { total: r2(r.v || 0), orders: r.c || 0 }; };
    const { results: low } = await DB.prepare("SELECT id, CASE WHEN size <> '' THEN name || ' · ' || size ELSE name END name, stock FROM products WHERE active = 1 AND stock <= low_stock_at ORDER BY stock").all();
    return json({
      today_revenue: r2(today.v), today_orders: today.c, yesterday_revenue: r2(yest.v), yesterday_orders: yest.c,
      month_revenue: r2(month.v), month_orders: month.c, last_month_to_date: r2(lastMtd.v),
      paid_month: r2(pay.paid), waiting_month: r2(pay.waiting), unpaid_month: r2(pay.unpaid),
      new_orders: n.v, active_orders: act.v, slips_to_check: slips.v, pending_dealers: pend.v, cod_unpaid: codUnpaid.v, cod_unpaid_total: r2(codUnpaid.t),
      new_customers_7d: newCust.v, customers_total: custs.v, dealers_total: dealers.v,
      profit_today: r2(pToday.v), profit_month: r2(pMonth.v), profit_last_month_to_date: r2(pLast.v), item_sales_month: r2(iMonth.v), products_without_cost: noCost.v,
      days, chart, top_products: top.map((t) => ({ name: t.name, qty: t.qty, total: r2(t.total), profit: r2(t.profit) })), channel: { retail: ch('retail'), dealer: ch('dealer') },
      low_stock: low, last7: chart.slice(-7).map((c) => ({ day: c.day, total: r2(c.paid + c.other) })),
    });
  }

  if (path === 'orders' && req.method === 'GET') {
    const { results: orders } = await DB.prepare(`SELECT o.*, c.tg_username FROM orders o LEFT JOIN customers c ON c.tg_user_id = o.tg_user_id WHERE o.created_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-90 days') ORDER BY o.order_no DESC LIMIT 500`).all();
    await attachItems(DB, orders);
    for (const o of orders) { o.customers = { tg_username: o.tg_username }; o.slip_path = o.slip_image_id; }
    return json({ orders });
  }

  let m;
  // Delete an order. Stock comes back unless it was delivered (done) or already cancelled (stock returned then).
  if ((m = path.match(/^orders\/([0-9a-f-]{36})\/delete$/)) && req.method === 'POST') {
    const o = await DB.prepare('SELECT * FROM orders WHERE id = ?').bind(m[1]).first();
    if (!o) return fail('រកមិនឃើញការបញ្ជាទិញ', 404);
    const stmts = [];
    if (o.status !== 'done' && o.status !== 'cancelled') stmts.push(DB.prepare('UPDATE products SET stock = stock + (SELECT COALESCE(SUM(qty),0) FROM order_items WHERE order_id = ? AND product_id = products.id) WHERE id IN (SELECT product_id FROM order_items WHERE order_id = ?)').bind(o.id, o.id));
    stmts.push(DB.prepare('DELETE FROM order_items WHERE order_id = ?').bind(o.id), DB.prepare('DELETE FROM orders WHERE id = ?').bind(o.id));
    if (o.slip_image_id) stmts.push(DB.prepare('DELETE FROM images WHERE id = ?').bind(o.slip_image_id));
    await DB.batch(stmts);
    return json({ ok: true, stock_returned: o.status !== 'done' && o.status !== 'cancelled' });
  }
  // Delete a product. Past orders keep their names, and their purchase price is kept so profit stays right.
  if ((m = path.match(/^products\/(\d+)\/delete$/)) && req.method === 'POST') {
    const p = await DB.prepare('SELECT * FROM products WHERE id = ?').bind(Number(m[1])).first();
    if (!p) return fail('Not found', 404);
    const stmts = [
      DB.prepare('UPDATE order_items SET unit_cost = ? WHERE product_id = ? AND unit_cost IS NULL').bind(Number(p.price_cost) || 0, p.id),
      DB.prepare('UPDATE order_items SET product_id = NULL WHERE product_id = ?').bind(p.id),
      DB.prepare('DELETE FROM products WHERE id = ?').bind(p.id),
    ];
    await DB.batch(stmts);
    await dropUnusedImages(DB, [p.image_url, ...photoList(p.images)]);
    return json({ ok: true });
  }

  if ((m = path.match(/^orders\/([0-9a-f-]{36})\/(status|paid|slip)$/))) {
    const o = await DB.prepare('SELECT * FROM orders WHERE id = ?').bind(m[1]).first();
    if (!o) return fail('រកមិនឃើញការបញ្ជាទិញ', 404);
    if (m[2] === 'slip') {
      const img = o.slip_image_id && await DB.prepare('SELECT mime, data FROM images WHERE id = ?').bind(o.slip_image_id).first();
      if (!img) return fail('គ្មានបង្កាន់ដៃ', 404);
      return new Response(new Uint8Array(img.data), { headers: { ...CORS, 'Content-Type': img.mime, 'Cache-Control': 'private, no-store' } });
    }
    if (m[2] === 'paid') {
      if (o.status === 'cancelled') return fail('ការបញ្ជាទិញនេះត្រូវបានបោះបង់');
      await DB.prepare("UPDATE orders SET payment_status = 'paid', updated_at = ? WHERE id = ?").bind(nowIso(), o.id).run();
      await tgSend(env, o.tg_user_id, esc(`💳 បានទទួលការបង់ប្រាក់ ${money(o.total)} សម្រាប់ការបញ្ជាទិញ #${o.order_no}។ អរគុណ!`));
      return json({ ok: true });
    }
    const status = str(body.status, 20);
    if (!(NEXT_OK[o.status] || []).includes(status)) return fail('មិនអាចប្តូរស្ថានភាពនេះបាន');
    const stmts = [DB.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status = ?').bind(status, nowIso(), o.id, o.status)];
    if (status === 'cancelled') stmts.push(DB.prepare('UPDATE products SET stock = stock + (SELECT COALESCE(SUM(qty),0) FROM order_items WHERE order_id = ? AND product_id = products.id) WHERE id IN (SELECT product_id FROM order_items WHERE order_id = ?)').bind(o.id, o.id));
    await DB.batch(stmts);
    await tgSend(env, o.tg_user_id, esc(STATUS_MSG[status].replace('{no}', o.order_no)));
    return json({ ok: true });
  }

  if (path === 'products' && req.method === 'GET') {
    const { results } = await DB.prepare('SELECT * FROM products ORDER BY sort, id').all();
    return json({ products: results.map((p) => ({ ...p, images: photoList(p.images), has_spice: !!p.has_spice, has_flavor: !!p.has_flavor, active: !!p.active })) });
  }
  // row order from the admin list: ids top to bottom
  if (path === 'products/reorder' && req.method === 'POST') {
    const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    if (!ids.length || ids.length > 1000 || new Set(ids).size !== ids.length) return fail('លំដាប់មិនត្រឹមត្រូវ');
    await DB.batch(ids.map((id, i) => DB.prepare('UPDATE products SET sort = ? WHERE id = ?').bind(i + 1, id)));
    return json({ ok: true });
  }
  // bulk add / update from the Excel or CSV template. Blank cells on an existing product keep what it has.
  if (path === 'products/import' && req.method === 'POST') {
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (!rows.length) return fail('ឯកសារគ្មានផលិតផល');
    if (rows.length > 500) return fail('យ៉ាងច្រើន ៥០០ ជួរក្នុងមួយដង');
    const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
    const yes = (v) => (v === null || v === undefined || v === '' ? null : v ? 1 : 0);
    const { results: have } = await DB.prepare('SELECT id FROM products').all();
    const ids = new Set(have.map((x) => x.id));
    let sort = (await DB.prepare('SELECT COALESCE(MAX(sort),0) m FROM products').first()).m;
    const stmts = []; let created = 0, updated = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {}, at = `ជួរ ${r.line || i + 2}: `;
      const name = str(r.name, 100), pr = num(r.price_retail), pd = num(r.price_dealer), pc = num(r.price_cost), st = num(r.stock), lo = num(r.low_stock_at);
      if (!name) return fail(at + 'គ្មានឈ្មោះ');
      if (pr === null || pd === null || !(pr >= 0) || !(pd >= 0)) return fail(at + 'សូមបញ្ចូលតម្លៃលក់ និងតម្លៃ Dealer');
      if ((pc !== null && !(pc >= 0)) || (st !== null && !(st >= 0)) || (lo !== null && !(lo >= 0))) return fail(at + 'លេខមិនត្រឹមត្រូវ');
      const id = r.id ? Number(r.id) : null;
      if (id && !ids.has(id)) return fail(at + `រកមិនឃើញផលិតផល id ${id}`);
      const desc = str(r.description, 500) || null;
      if (id) {
        stmts.push(DB.prepare('UPDATE products SET name=?, category=?, size=?, unit=?, description=COALESCE(?, description), price_retail=?, price_dealer=?, price_cost=COALESCE(?, price_cost), stock=COALESCE(?, stock), low_stock_at=COALESCE(?, low_stock_at), has_spice=COALESCE(?, has_spice), active=COALESCE(?, active), has_flavor=COALESCE(?, has_flavor) WHERE id = ?')
          .bind(name, str(r.category, 60), str(r.size, 60), str(r.unit, 30), desc, r2(pr), r2(pd), pc === null ? null : r2(pc), st === null ? null : Math.floor(st), lo === null ? null : Math.floor(lo), yes(r.has_spice), yes(r.active), yes(r.has_flavor), id));
        updated++;
      } else {
        stmts.push(DB.prepare('INSERT INTO products (name, category, size, unit, description, price_retail, price_dealer, price_cost, stock, low_stock_at, has_spice, active, sort, has_flavor) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .bind(name, str(r.category, 60), str(r.size, 60), str(r.unit, 30), desc, r2(pr), r2(pd), r2(pc || 0), Math.floor(st || 0), lo === null ? 10 : Math.floor(lo), yes(r.has_spice) ?? 1, yes(r.active) ?? 1, ++sort, yes(r.has_flavor) ?? 0));
        created++;
      }
    }
    await DB.batch(stmts);
    return json({ ok: true, created, updated });
  }
  if (path === 'products' && req.method === 'POST') {
    const name = str(body.name, 100);
    const pr = Number(body.price_retail), pd = Number(body.price_dealer);
    if (!name) return fail('សូមបញ្ចូលឈ្មោះ');
    if (!(pr >= 0) || !(pd >= 0)) return fail('សូមបញ្ចូលតម្លៃទាំងពីរ');
    const v = [name, str(body.description, 500) || null, str(body.image_url, 500) || null, r2(pr), r2(pd),
      Math.max(0, Math.floor(Number(body.stock) || 0)), Math.max(0, Math.floor(Number(body.low_stock_at) || 0)),
      body.has_spice ? 1 : 0, body.active ? 1 : 0, 'sort' in body && body.sort !== null && body.sort !== '' ? Math.floor(Number(body.sort) || 0) : null, Math.max(0, r2(Number(body.price_cost) || 0)),
      str(body.category, 60), str(body.size, 60), str(body.unit, 30)];
    const photos = cleanPhotos(body.images); // null = leave the gallery as it is
    if (body.id) {
      const old = await DB.prepare('SELECT image_url, images FROM products WHERE id = ?').bind(Number(body.id)).first();
      if (!old) return fail('Not found', 404);
      await DB.prepare('UPDATE products SET name=?, description=?, image_url=?, price_retail=?, price_dealer=?, stock=?, low_stock_at=?, has_spice=?, active=?, sort=COALESCE(?, sort), price_cost=?, category=?, size=?, unit=?, images=COALESCE(?, images), has_flavor=COALESCE(?, has_flavor) WHERE id = ?').bind(...v, photos ? JSON.stringify(photos) : null, 'has_flavor' in body ? (body.has_flavor ? 1 : 0) : null, Number(body.id)).run();
      await dropUnusedImages(DB, [old.image_url, ...photoList(old.images)]);
      return json({ ok: true, id: Number(body.id) });
    }
    if (v[9] === null) v[9] = (await DB.prepare('SELECT COALESCE(MAX(sort),0) + 1 m FROM products').first()).m; // new products go to the bottom
    const ins = await DB.prepare('INSERT INTO products (name, description, image_url, price_retail, price_dealer, stock, low_stock_at, has_spice, active, sort, price_cost, category, size, unit, images, has_flavor) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(...v, JSON.stringify(photos || []), body.has_flavor ? 1 : 0).run();
    return json({ ok: true, id: ins.meta && ins.meta.last_row_id });
  }

  if (path === 'upload' && req.method === 'POST') {
    const img = readDataUrl(body.image);
    if (!img) return fail('រូបភាពមិនត្រឹមត្រូវ');
    if (img.error) return fail(img.error);
    const id = crypto.randomUUID();
    await DB.prepare("INSERT INTO images (id, kind, mime, data) VALUES (?, 'public', ?, ?)").bind(id, img.mime, img.bytes).run();
    return json({ url: `${url.origin}/img/${id}` });
  }

  if (path === 'customers' && req.method === 'GET') {
    const { results } = await DB.prepare("SELECT c.*, COALESCE(o.n, 0) order_count, COALESCE(o.t, 0) order_total FROM customers c LEFT JOIN (SELECT tg_user_id, COUNT(*) n, SUM(total) t FROM orders WHERE status <> 'cancelled' GROUP BY tg_user_id) o ON o.tg_user_id = c.tg_user_id ORDER BY c.created_at DESC LIMIT 1000").all();
    return json({ customers: results });
  }
  if ((m = path.match(/^customers\/(\d+)\/dealer$/)) && req.method === 'POST') {
    const status = str(body.status, 20);
    if (!['none', 'approved', 'rejected'].includes(status)) return fail('Bad status');
    const c = await DB.prepare('SELECT * FROM customers WHERE tg_user_id = ?').bind(Number(m[1])).first();
    if (!c) return fail('Not found', 404);
    await DB.prepare('UPDATE customers SET dealer_status = ?, dealer_decided_at = ?, updated_at = ? WHERE tg_user_id = ?').bind(status, nowIso(), nowIso(), c.tg_user_id).run();
    if (status === 'approved') await tgSend(env, c.tg_user_id, `🤝 សំណើ Dealer${c.shop_name ? ` សម្រាប់ហាង <b>${esc(c.shop_name)}</b>` : ''} ត្រូវបានអនុម័ត! បើក App ម្តងទៀតដើម្បីឃើញតម្លៃ Dealer។`);
    if (status === 'rejected') await tgSend(env, c.tg_user_id, `សូមអភ័យទោស សំណើ Dealer${c.shop_name ? ` សម្រាប់ហាង <b>${esc(c.shop_name)}</b>` : ''} មិនត្រូវបានអនុម័តទេ។ អ្នកនៅតែអាចទិញក្នុងតម្លៃធម្មតាបាន។`);
    return json({ ok: true });
  }

  // Admin by Telegram: only a password-signed-in admin can give or take it away
  if ((m = path.match(/^customers\/(\d+)\/admin$/)) && req.method === 'POST') {
    if (!sess.admin_id) return fail('ផ្តល់សិទ្ធិ Admin បានតែពីគេហទំព័រ ដែលចូលដោយពាក្យសម្ងាត់', 403);
    const on = body.is_admin ? 1 : 0;
    const c = await DB.prepare('SELECT * FROM customers WHERE tg_user_id = ?').bind(Number(m[1])).first();
    if (!c) return fail('Not found', 404);
    await DB.prepare('UPDATE customers SET is_admin = ?, updated_at = ? WHERE tg_user_id = ?').bind(on, nowIso(), c.tg_user_id).run();
    if (on) await tgSend(env, c.tg_user_id, '🔐 គណនី Telegram របស់អ្នកជា Admin ហាងណែមហើយ។ បើកហាង → គណនី → ផ្ទាំង Admin\n\nYour Telegram account is now a Nem Store admin. Open the shop → Account → Admin.');
    return json({ ok: true });
  }

  // Telegram bot: connect (webhook + menu button), status, test alert
  if (path === 'telegram/connect' && req.method === 'POST') {
    const shopUrl = str(body.shop_url, 300);
    if (!/^https:\/\/[^\s]+$/.test(shopUrl)) return fail('Shop link must start with https://');
    const me = await tgApi(env, 'getMe');
    if (!me.ok) return fail('Bot token is wrong or missing: ' + (me.description || ''), 400);
    const hook = await tgApi(env, 'setWebhook', { url: `${url.origin}/tg/webhook`, secret_token: await hookSecret(env), allowed_updates: ['message'], drop_pending_updates: true });
    if (!hook.ok) return fail('Telegram refused the webhook: ' + (hook.description || ''), 502);
    await tgApi(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'ហាងណែម', web_app: { url: shopUrl } } });
    await DB.prepare('UPDATE settings SET shop_url = ?, updated_at = ? WHERE id = 1').bind(shopUrl, nowIso()).run();
    return json({ ok: true, bot: me.result.username });
  }
  if (path === 'telegram/status') {
    const info = await tgApi(env, 'getWebhookInfo');
    const r = info.result || {};
    return json({ connected: !!info.ok && r.url === `${url.origin}/tg/webhook`, last_error: r.last_error_message || null, pending: r.pending_update_count || 0 });
  }
  if (path === 'telegram/test' && req.method === 'POST') {
    const chat = await adminChat(env);
    if (!chat) return fail('សូមដាក់ Telegram chat id ហើយចុចរក្សាទុកសិន');
    const r = await tgApi(env, 'sendMessage', { chat_id: chat, parse_mode: 'HTML', text: '🔔 <b>សាកល្បងការជូនដំណឹង</b>\nការបញ្ជាទិញថ្មី និងសំណើ Dealer នឹងមកដល់ chat នេះ។\n\nTest alert: new orders and dealer requests will arrive here. ✅' });
    if (!r.ok) return fail('ផ្ញើមិនបាន: ' + (r.description || '') + ' — ពិនិត្យ chat id ហើយប្រាកដថា bot នៅក្នុងក្រុម', 400);
    return json({ ok: true });
  }

  if (path === 'settings/flavors' && req.method === 'POST') {
    const list = Array.isArray(body.flavors) ? body.flavors : [];
    const clean = [], seen = new Set();
    for (const f of list.slice(0, 10)) { const n = str(f && f.name, 40); if (n && !seen.has(n)) { seen.add(n); clean.push({ name: n, on: !!f.on }); } }
    await DB.prepare('UPDATE settings SET flavors = ?, updated_at = ? WHERE id = 1').bind(JSON.stringify(clean), nowIso()).run();
    return json({ ok: true, flavors: clean });
  }
  if (path === 'settings' && req.method === 'GET') return json({ settings: await DB.prepare('SELECT * FROM settings WHERE id = 1').first() });
  if (path === 'settings' && req.method === 'POST') {
    const before = await DB.prepare('SELECT khqr_image_url, welcome_image_url FROM settings WHERE id = 1').first() || {};
    if ('pay_cod' in body) await DB.prepare('UPDATE settings SET pay_khqr = ?, pay_cod = ?, cod_dealer = ? WHERE id = 1').bind(body.pay_khqr === false ? 0 : 1, body.pay_cod ? 1 : 0, body.cod_dealer ? 1 : 0).run();
    if ('welcome_image_url' in body) await DB.prepare('UPDATE settings SET welcome_image_url = ? WHERE id = 1').bind(str(body.welcome_image_url, 500) || null).run();
    await DB.prepare('UPDATE settings SET shop_name=?, shop_phone=?, khqr_image_url=?, khqr_account_name=?, delivery_fee=?, dealer_min_qty=?, admin_chat_id=?, updated_at=? WHERE id = 1').bind(
      str(body.shop_name, 100) || 'ហាងណែម', str(body.shop_phone, 40) || null, str(body.khqr_image_url, 500) || null, str(body.khqr_account_name, 100) || null,
      Math.max(0, r2(Number(body.delivery_fee) || 0)), Math.max(0, Math.floor(Number(body.dealer_min_qty) || 0)), str(body.admin_chat_id, 40) || null, nowIso()).run();
    await dropUnusedImages(DB, [before.khqr_image_url, before.welcome_image_url]);
    return json({ ok: true });
  }

  return fail('Not found', 404);
}

async function newSession(DB, adminId, email) {
  const token = randomHex(32);
  await DB.batch([
    DB.prepare('INSERT INTO sessions (token_hash, admin_id, expires_at) VALUES (?, ?, ?)').bind(await sha256(token), adminId, Date.now() + SESSION_DAYS * 864e5),
    DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()),
  ]);
  return { token, email };
}
