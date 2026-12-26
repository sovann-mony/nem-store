# Nem Store · ហាងណែម

Online shop for selling nem, built the same way as Credit Card Hub:

- **Telegram mini app** for customers and dealers: browse, order, pay by KHQR, track orders, apply to become a dealer.
- **Website** for the shop owner (admin): dashboard, orders, products & stock, dealers & customers, settings.
- One static page (`index.html`) on **GitHub Pages**, with **Supabase** as the database.

It runs in **demo mode** (sample data, nothing saved) until you paste your Supabase keys. Open `index.html` in a browser to try both sides.

---

## Files

| File | What it is |
|------|------------|
| `index.html` | The whole app (shop + admin). Demo mode until you add keys. |
| `supabase_schema.sql` | Tables, security rules, order logic, storage buckets, all in their own `nem` schema. Run once in Supabase. |
| `supabase/functions/nem-tg/index.ts` | Edge Function: checks the Telegram signature, then serves the shop (catalog, orders, payment slips, dealer requests) and alerts the admin chat. |
| `supabase/functions/nem-notify/index.ts` | Edge Function: messages a customer when the admin confirms / ships / completes / cancels an order, marks it paid, or decides a dealer request. |

## How it works

- **Customers** open the bot → mini app. They are identified by their Telegram account, so they don't need a password.
- **Dealers** ask from *គណនី → ក្លាយជា Dealer*. You approve them on the website. After that they see the **dealer price** on every product, and their orders are charged at dealer price.
- **Prices are worked out in the database**, never taken from the phone, so nobody can fake a price or use dealer prices without approval. Stock goes down when an order is placed and back up if you cancel it.
- **Open shop, pay to order**: anyone who opens the mini app sees every product and price straight away, with no sign-up. To order, they must fill in name, phone and address, pay your KHQR and attach the payment screenshot on the same page. The order button stays locked until the screenshot is attached. You get the order and the screenshot in one Telegram alert, check it, and press **បានបង់** on the website.
- **Alerts**: new orders, payment slips and dealer requests go to your admin Telegram chat. Customers get a message when their order status changes.

---

## Deploy — Part A: Supabase

Nem Store keeps everything in its own **`nem` schema**, so it can live inside an existing Supabase project (it runs inside the **mymoney** project) without touching that app's tables. It also uses its own storage buckets (`nem-public`, `nem-slips`), its own sign-up trigger and functions named `nem-tg` / `nem-notify`.

1. Open the project in **supabase.com** (or create a new one, region Singapore).
2. **SQL Editor → New query** → paste all of `supabase_schema.sql` → **Run**. It creates everything, plus 3 sample products. Edit those prices later in the website.
3. **Project Settings → Data API → Exposed schemas** → add **`nem`** → Save. (Without this the website gets "schema must be one of…" errors.)
4. Admin login: use an existing user of the project (e.g. your mymoney login), or **Authentication → Users → Add user**.
5. Make yourself admin (SQL Editor):
   ```sql
   update nem.profiles set role = 'admin' where email = 'YOUR_EMAIL_HERE';
   ```
5. **Project Settings → API**: copy the **Project URL** and the **anon / publishable** key.

## Deploy — Part B: wire the app

In `index.html`, near the top (CONFIG):
```js
const SUPABASE_URL      = "https://xxxx.supabase.co";
const SUPABASE_ANON_KEY = "your anon/publishable key";
const BOT_USERNAME      = "YourNemBot";   // without @
```

## Deploy — Part C: GitHub Pages

1. Push these files to your GitHub repo.
2. **Settings → Pages → Deploy from a branch → `main` / root → Save**.
3. Your site is live at `https://<username>.github.io/<repo>/`. Opening it in a browser shows the **admin sign-in**.

## Deploy — Part D: Telegram bot + mini app

1. In Telegram, open **@BotFather** → `/newbot` → pick a name → copy the **bot token**.
2. `/mybots` → your bot → **Bot Settings → Menu Button** → set the URL to your GitHub Pages link and the title to `ហាងណែម`.
   Customers now tap the menu button to open the shop.
3. Create a Telegram group for order alerts, add the bot to it, and get its chat id (for example, forward a group message to @RawDataBot; ids for groups start with `-100`).

## Deploy — Part E: Edge Functions (required before real customers)

**In the dashboard (no install):** Edge Functions → **Deploy a new function → Via Editor**, name it `nem-tg`, paste `supabase/functions/nem-tg/index.ts`, deploy. Do the same for `nem-notify`. In each function's **Details**, turn **Verify JWT** off. Then **Edge Functions → Secrets**: add `BOT_TOKEN` (from BotFather) and optionally `TG_ADMIN_CHAT_ID`.

**Or with the CLI:**
```bash
supabase login
supabase link --project-ref <your-project-ref>
supabase secrets set BOT_TOKEN=<token from BotFather>
supabase secrets set TG_ADMIN_CHAT_ID=<group chat id>      # or set it later in Admin → ការកំណត់
supabase functions deploy nem-tg --no-verify-jwt
supabase functions deploy nem-notify --no-verify-jwt
```
Verify JWT off is correct here: `nem-tg` checks Telegram's signature itself, and `nem-notify` checks that the caller is a signed-in admin.

## First-time setup in the website

1. Sign in on your GitHub Pages link.
2. **ការកំណត់ (Settings)**: shop name, phone, delivery fee, dealer minimum pieces (0 = none), upload your **KHQR** picture and account name, admin chat id.
3. **ផលិតផល & ស្តុក (Products)**: set your real prices, both normal and dealer, plus stock and photos.
4. Test from Telegram: place an order, upload a slip, then confirm it from the website.

---

## Data model (quick reference)

- **products**: name, photo, `price_retail`, `price_dealer`, `stock`, low-stock alert level, spice choice on/off, active.
- **customers**: one per Telegram user; `dealer_status` = none / pending / approved / rejected; dealer shop name and location.
- **orders**: `price_type` retail/dealer, `status` new → confirmed → delivering → done (or cancelled), `payment_status` unpaid → submitted → paid, slip photo path.
- **order_items**: product name, spice level, quantity and price, copied at order time.
- **settings**: one row: shop info, KHQR, delivery fee, dealer minimum, admin chat id.
- **profiles**: website users; `role = 'admin'` can manage everything.

Storage: `nem-public` (product photos, KHQR picture, public) and `nem-slips` (payment screenshots, admins only). All tables are in the `nem` schema.
