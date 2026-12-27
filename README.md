# Nem Store · ហាងណែម

Online shop for selling nem:

- **Telegram mini app** for customers and dealers: browse every product and price with no sign-up. To order, they fill in name, phone and address, pay your KHQR and attach the payment screenshot. Dealers apply in the app; once approved they see and pay dealer prices.
- **Admin website** for the shop owner: dashboard, orders (confirm → deliver → done, view payment screenshot, mark paid, cancel), products & stock with normal and dealer prices, dealers & customers, settings.
- **Hosting:** the page (`index.html`) on **GitHub Pages**; the backend is one **Cloudflare Worker** (`worker.js`) with a **D1** database. Photos and payment screenshots are kept in D1 too, so no R2 or payment card is needed.

`index.html` runs in **demo mode** (sample data, nothing saved) until you put your Worker address in it.

## Files

| File | What it is |
|------|------------|
| `index.html` | The whole front end: mini app shop + admin website. |
| `worker.js` | Cloudflare Worker: Telegram signature check, shop API, admin login, admin API, photos, Telegram alerts. Creates its D1 tables by itself on first run. |
| `wrangler.toml` | Only needed if you deploy with the `wrangler` command line instead of the dashboard. |

## How it works

- Customers are identified by their **Telegram account**: the Worker checks Telegram's signature on every call with your bot token. No passwords for customers.
- **Prices, dealer status and stock are decided in the Worker**, never taken from the phone. An order, its stock change and its screenshot are saved in one transaction: if the last pieces sell a moment earlier, nothing is saved and the customer is told.
- **Admin** signs in with email + password. Passwords are stored salted and hashed (PBKDF2); sessions last 30 days; 5 wrong passwords lock that email for 15 minutes.
- **Telegram alerts:** new orders (with the payment screenshot) and dealer requests go to your admin chat. Customers get a message when you confirm, ship, complete or cancel their order, mark it paid, or decide their dealer request.

---

## Deploy (Cloudflare dashboard, no installs)

### 1. D1 database
Cloudflare dashboard → **Storage & Databases → D1** → **Create** → name `nem-store` → Create. No SQL needed: the Worker creates the tables (and 3 sample products) the first time it runs.

### 2. Worker
1. **Workers & Pages → Create → Worker** (Hello World) → name `nem-store-api` → Deploy.
2. **Edit code** → replace everything with the contents of `worker.js` → **Deploy**.
3. Worker → **Settings → Bindings → Add → D1 database**: variable name **`DB`**, database `nem-store`.
4. Worker → **Settings → Variables and Secrets**:
   - `ADMIN_EMAIL` (Text): your email. Only this email can set the first admin password.
   - `BOT_TOKEN` (**Secret**): the token from @BotFather.
   - `TG_ADMIN_CHAT_ID` (Text, optional): chat that gets order alerts. You can also set it later in Admin → Settings.
5. Copy the Worker's address, e.g. `https://nem-store-api.<you>.workers.dev`. Opening it should show `{"ok":true,"app":"Nem Store API"}`.

### 3. Website
In `index.html` (CONFIG near the top):
```js
const WORKER_URL   = "https://nem-store-api.<you>.workers.dev";
const BOT_USERNAME = "YourNemBot";   // without @
```
Commit it to the repo. GitHub Pages (Settings → Pages → `main` / root) serves it at `https://<username>.github.io/nem-store/`.

### 4. First admin sign-in
Open the GitHub Pages link → **"ចូលលើកដំបូង? កំណត់ពាក្យសម្ងាត់"** → enter `ADMIN_EMAIL` and choose a password (8+ characters). Next time just sign in.

### 5. Telegram
1. @BotFather → your bot → **Bot Settings → Menu Button** → URL = your GitHub Pages link, title `ហាងណែម`.
2. Create a group for order alerts, add the bot, get the group's chat id (forward a message from it to @RawDataBot; group ids start with `-100`) and put it in Admin → Settings.

### 6. Set up the shop
Admin → **Settings**: shop name, phone, delivery fee, dealer minimum, **KHQR picture** and account name. Admin → **Products**: your real prices (normal and dealer), stock and photos. The 3 sample products have made-up prices.

---

## Deploy with the command line instead (optional)

```bash
npm i -g wrangler
wrangler login
wrangler d1 create nem-store          # put the printed database_id into wrangler.toml
wrangler secret put BOT_TOKEN
wrangler deploy
```
Set `ADMIN_EMAIL` in `wrangler.toml` under `[vars]` before deploying.

## Data (D1 tables)

`settings` (one row), `products` (normal + dealer price, stock, low-stock alert level, spice choice, active), `customers` (one per Telegram user; dealer status none/pending/approved/rejected), `orders` (retail/dealer price, status new → confirmed → delivering → done or cancelled, payment unpaid → submitted → paid), `order_items` (copied at order time), `images` (product photos and KHQR = public; payment screenshots = admin only), `admins`, `sessions`, `login_attempts`.

Limits on Cloudflare's free plan are generous for a small shop (100,000 Worker requests/day, 5 GB D1). Each picture is kept under 1.5 MB; the app shrinks photos before sending.
