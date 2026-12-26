// Supabase Edge Function: tg
// The only door between the Telegram mini app (customers + dealers) and the
// database. The mini app sends Telegram's `initData`; we check its signature with
// the bot token, so we know exactly which Telegram user is calling. Then we do the
// work with the service-role key. The browser never gets direct database access.
//
// Secrets (supabase secrets set ...):
//   BOT_TOKEN            required - token from @BotFather
//   TG_ADMIN_CHAT_ID     optional - chat that gets new-order alerts
//                                   (otherwise Admin → Settings → Telegram chat id is used)
//   TG_MAX_AGE_SECONDS   optional - how old initData may be (default 86400 = 1 day)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.
//
// Deploy:  supabase functions deploy tg --no-verify-jwt

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const enc = new TextEncoder();
async function hmac(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}
const toHex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// Verify Telegram WebApp initData. Returns the Telegram user or null.
async function verifyInitData(initData: string, botToken: string, maxAge: number) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const secret = await hmac(enc.encode("WebAppData"), botToken);
  const entries = [...params.entries()];
  const calcFor = async (es: [string, string][]) =>
    toHex(await hmac(secret, es.map(([k, v]) => `${k}=${v}`).sort().join("\n")));
  let ok = safeEqual(await calcFor(entries), hash);
  if (!ok) ok = safeEqual(await calcFor(entries.filter(([k]) => k !== "signature")), hash);
  if (!ok) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > maxAge) return null;
  try {
    const user = JSON.parse(params.get("user") || "null");
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const money = (n: unknown) => "$" + Number(n || 0).toFixed(2);
const SPICE: Record<string, string> = { none: "មិនហឹរ", mild: "ហឹរតិច", hot: "ហឹរខ្លាំង" };

// Read a payment screenshot sent as a data URL. Returns null if it is not a usable image.
function readImage(v: unknown): { bytes: Uint8Array; type: string; ext: string } | { error: string } | null {
  const dataUrl = typeof v === "string" ? v : "";
  const m = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  const bytes = Uint8Array.from(atob(m[2]), (ch) => ch.charCodeAt(0));
  if (bytes.length > 4 * 1024 * 1024) return { error: "រូបភាពធំពេក (អតិបរមា 4MB)" };
  return { bytes, type: m[1], ext: m[1] === "image/png" ? "png" : m[1] === "image/webp" ? "webp" : "jpg" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const botToken = Deno.env.get("BOT_TOKEN");
  if (!botToken) return json({ error: "Server is not configured (BOT_TOKEN missing)." }, 500);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Bad request." }, 400); }

  const maxAge = Number(Deno.env.get("TG_MAX_AGE_SECONDS") || 86400);
  const user = await verifyInitData(str(body.initData, 4096), botToken, maxAge);
  if (!user) return json({ error: "សូមបើក App តាម Telegram bot។" }, 401);
  const uid: number = user.id;

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const getSettings = async () => (await db.from("settings").select("*").eq("id", 1).single()).data ?? {};

  // send a message to the admin chat (never fails the request)
  const tellAdmin = async (text: string, photo?: { bytes: Uint8Array; type: string }) => {
    try {
      const s: any = await getSettings();
      const chat = Deno.env.get("TG_ADMIN_CHAT_ID") || s.admin_chat_id;
      if (!chat) return;
      if (photo) {
        const fd = new FormData();
        fd.append("chat_id", String(chat));
        fd.append("caption", text);
        fd.append("parse_mode", "HTML");
        fd.append("photo", new Blob([photo.bytes], { type: photo.type }), "slip.jpg");
        await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, { method: "POST", body: fd });
      } else {
        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true }),
        });
      }
    } catch (e) {
      console.log("admin alert failed", String(e));
    }
  };

  // make sure this Telegram user has a customer row
  const ensureCustomer = async () => {
    const { data } = await db.from("customers").select("*").eq("tg_user_id", uid).maybeSingle();
    if (data) {
      if ((user.username || null) !== data.tg_username) {
        await db.from("customers").update({ tg_username: user.username || null }).eq("tg_user_id", uid);
      }
      return data;
    }
    const name = [user.first_name, user.last_name].filter(Boolean).join(" ").slice(0, 100) || null;
    const { data: created, error } = await db.from("customers")
      .insert({ tg_user_id: uid, tg_username: user.username || null, name })
      .select("*").single();
    if (error) throw error;
    return created;
  };

  const publicSettings = (s: any) => ({
    shop_name: s.shop_name, shop_phone: s.shop_phone, khqr_image_url: s.khqr_image_url,
    khqr_account_name: s.khqr_account_name, delivery_fee: Number(s.delivery_fee || 0),
    dealer_min_qty: Number(s.dealer_min_qty || 0),
  });
  const publicCustomer = (c: any) => ({
    name: c.name, phone: c.phone, address: c.address, dealer_status: c.dealer_status,
    shop_name: c.shop_name, shop_location: c.shop_location, tg_username: c.tg_username,
  });

  try {
    const action = str(body.action, 40);

    // ---- when the mini app opens: who am I + shop settings ----
    if (action === "me") {
      const c = await ensureCustomer();
      return json({ customer: publicCustomer(c), settings: publicSettings(await getSettings()) });
    }

    // ---- product list, priced for this user ----
    if (action === "catalog") {
      const c = await ensureCustomer();
      const dealer = c.dealer_status === "approved";
      const { data, error } = await db.from("products")
        .select("id,name,description,image_url,price_retail,price_dealer,stock,has_spice")
        .eq("active", true).order("sort").order("id");
      if (error) throw error;
      const products = (data ?? []).map((p: any) => ({
        id: p.id, name: p.name, description: p.description, image_url: p.image_url,
        has_spice: p.has_spice, stock: p.stock,
        price: Number(dealer ? p.price_dealer : p.price_retail),
        price_retail: Number(p.price_retail),        // shown crossed out for dealers
      }));
      return json({ products, dealer });
    }

    // ---- save name / phone / address ----
    if (action === "save_profile") {
      await ensureCustomer();
      const patch = { name: str(body.name, 100) || null, phone: str(body.phone, 40) || null, address: str(body.address, 300) || null };
      const { data, error } = await db.from("customers").update(patch).eq("tg_user_id", uid).select("*").single();
      if (error) throw error;
      return json({ customer: publicCustomer(data) });
    }

    // ---- ask to become a dealer ----
    if (action === "apply_dealer") {
      const c = await ensureCustomer();
      if (c.dealer_status === "approved") return json({ customer: publicCustomer(c) });
      const shop_name = str(body.shop_name, 100), shop_location = str(body.shop_location, 200);
      const name = str(body.name, 100), phone = str(body.phone, 40);
      if (!shop_name || !shop_location || !name || !phone) {
        return json({ error: "សូមបំពេញព័ត៌មានទាំងអស់។" }, 400);
      }
      const { data, error } = await db.from("customers").update({
        shop_name, shop_location, name, phone, dealer_status: "pending", dealer_applied_at: new Date().toISOString(),
      }).eq("tg_user_id", uid).select("*").single();
      if (error) throw error;
      await tellAdmin([
        `🤝 <b>សំណើធ្វើ Dealer ថ្មី</b>`, ``,
        `🏪 ហាង: <b>${esc(shop_name)}</b>`,
        `👤 ម្ចាស់: ${esc(name)}${user.username ? ` (@${esc(user.username)})` : ""}`,
        `📞 ${esc(phone)}`,
        `📍 ${esc(shop_location)}`, ``,
        `អនុម័តនៅក្នុងគេហទំព័រ Admin → Dealer`,
      ].join("\n"));
      return json({ customer: publicCustomer(data) });
    }

    // ---- place an order (prices and stock are handled in the database) ----
    if (action === "place_order") {
      await ensureCustomer();
      const items = Array.isArray(body.items) ? body.items.slice(0, 50).map((i: any) => ({
        product_id: Number(i.product_id), qty: Math.floor(Number(i.qty)),
        spice: ["none", "mild", "hot"].includes(i.spice) ? i.spice : null,
      })) : [];
      const name = str(body.name, 100), phone = str(body.phone, 40), address = str(body.address, 300), note = str(body.note, 500);
      const slip = readImage(body.slip);
      if (!slip) return json({ error: "សូមភ្ជាប់រូបបង្កាន់ដៃបង់ប្រាក់" }, 400);
      if ("error" in slip) return json({ error: slip.error }, 400);
      const { data: order, error } = await db.rpc("create_order", {
        p_tg_user_id: uid, p_items: items, p_name: name, p_phone: phone, p_address: address, p_note: note,
      });
      if (error) {
        const m = error.message || "";
        const nice = m.includes("Not enough stock") ? m.replace("Not enough stock for", "ស្តុកមិនគ្រប់គ្រាន់សម្រាប់").replace("only", "នៅសល់").replace("left", "")
          : m.includes("at least") ? `Dealer ត្រូវទិញយ៉ាងតិច ${m.replace(/\D+/g, "")} ដុំ`
          : m.includes("required") ? "សូមបំពេញ ឈ្មោះ លេខទូរស័ព្ទ និងអាសយដ្ឋាន"
          : m.includes("no longer available") ? "មានផលិតផលខ្លះលែងលក់ហើយ សូមពិនិត្យកន្ត្រកម្តងទៀត"
          : m.includes("empty") ? "កន្ត្រកទទេ" : "បញ្ជាទិញមិនបាន សូមព្យាយាមម្តងទៀត";
        console.log("create_order failed", m);
        return json({ error: nice }, 400);
      }
      // remember delivery details for next time
      await db.from("customers").update({ name, phone, address }).eq("tg_user_id", uid);
      // save the payment screenshot with the order
      const path = `${order.id}/${Date.now()}.${slip.ext}`;
      const up = await db.storage.from("slips").upload(path, slip.bytes, { contentType: slip.type, upsert: false });
      const slipOk = !up.error;
      if (slipOk) await db.from("orders").update({ slip_path: path, payment_status: "submitted" }).eq("id", order.id);
      else console.log("slip upload failed", up.error?.message);
      const { data: lines } = await db.from("order_items").select("name,qty,spice,unit_price,line_total").eq("order_id", order.id);
      const msg = [
        `🛒 <b>ការបញ្ជាទិញថ្មី #${order.order_no}</b>${order.price_type === "dealer" ? " · 🤝 Dealer" : ""}`, ``,
        ...(lines ?? []).map((l: any) => `• ${esc(l.name)}${l.spice ? ` (${SPICE[l.spice]})` : ""} × ${l.qty} = ${money(l.line_total)}`),
        ``,
        `💵 សរុប: <b>${money(order.total)}</b> · ${slipOk ? "🧾 បានផ្ញើបង្កាន់ដៃ សូមពិនិត្យ" : "⚠️ ផ្ញើបង្កាន់ដៃមិនបាន"}`,
        `👤 ${esc(name)}${user.username ? ` (@${esc(user.username)})` : ""}`,
        `📞 ${esc(phone)}`,
        `📍 ${esc(address)}`,
        ...(note ? [`📝 ${esc(note)}`] : []),
      ].join("\n");
      // Telegram photo captions are limited to 1024 characters; long orders go as text after the photo
      if (slipOk && msg.length <= 1000) await tellAdmin(msg, { bytes: slip.bytes, type: slip.type });
      else { if (slipOk) await tellAdmin(`🧾 បង្កាន់ដៃ #${order.order_no}`, { bytes: slip.bytes, type: slip.type }); await tellAdmin(msg); }
      return json({ order: { id: order.id, order_no: order.order_no, total: Number(order.total) }, slip_ok: slipOk });
    }

    // ---- my orders ----
    if (action === "my_orders") {
      const { data, error } = await db.from("orders")
        .select("id,order_no,status,payment_status,price_type,total,subtotal,delivery_fee,created_at,address,order_items(name,qty,spice,unit_price,line_total)")
        .eq("tg_user_id", uid).order("created_at", { ascending: false }).limit(30);
      if (error) throw error;
      return json({ orders: data ?? [] });
    }

    // ---- upload the KHQR payment screenshot ----
    if (action === "upload_slip") {
      const orderId = str(body.order_id, 60);
      const img = readImage(body.image);
      if (!img) return json({ error: "រូបភាពមិនត្រឹមត្រូវ" }, 400);
      if ("error" in img) return json({ error: img.error }, 400);
      const { bytes } = img;
      const { data: order } = await db.from("orders").select("id,order_no,tg_user_id,status,payment_status,total,name")
        .eq("id", orderId).maybeSingle();
      if (!order || Number(order.tg_user_id) !== uid) return json({ error: "រកមិនឃើញការបញ្ជាទិញ" }, 404);
      if (order.status === "cancelled") return json({ error: "ការបញ្ជាទិញនេះត្រូវបានបោះបង់" }, 400);
      if (order.payment_status === "paid") return json({ error: "បានបង់រួចហើយ" }, 400);
      const path = `${order.id}/${Date.now()}.${img.ext}`;
      const up = await db.storage.from("slips").upload(path, bytes, { contentType: img.type, upsert: false });
      if (up.error) throw up.error;
      await db.from("orders").update({ slip_path: path, payment_status: "submitted" }).eq("id", order.id);
      await tellAdmin(
        `🧾 <b>បង្កាន់ដៃបង់ប្រាក់ #${order.order_no}</b>\n👤 ${esc(order.name)} · ${money(order.total)}\nពិនិត្យ ហើយចុច "បានបង់" នៅក្នុងគេហទំព័រ Admin`,
        { bytes, type: img.type },
      );
      return json({ ok: true });
    }

    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    console.log("tg error", String((e as any)?.message || e));
    return json({ error: "មានបញ្ហា សូមព្យាយាមម្តងទៀត" }, 500);
  }
});
