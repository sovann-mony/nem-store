// Supabase Edge Function: notify
// Sends Telegram messages to a customer when an admin changes something:
//   * order status (បានបញ្ជាក់ / កំពុងដឹក / រួចរាល់ / បោះបង់) or payment confirmed
//   * dealer request approved / rejected
//
// Called from the admin website right after the change is saved. It trusts only
// the database: it checks that the caller is a signed-in admin, then reads the
// order or customer itself and writes the message from that.
//
// Secrets: BOT_TOKEN (same as the tg function)
// Deploy:  supabase functions deploy notify --no-verify-jwt
// (we check the admin's sign-in ourselves below)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const money = (n: unknown) => "$" + Number(n || 0).toFixed(2);

const STATUS_TEXT: Record<string, string> = {
  confirmed: "✅ ការបញ្ជាទិញ #{no} ត្រូវបានបញ្ជាក់ ហើយកំពុងរៀបចំ។",
  delivering: "🛵 ការបញ្ជាទិញ #{no} កំពុងដឹកជញ្ជូនមកកាន់អ្នក។",
  done: "🎉 ការបញ្ជាទិញ #{no} បានដឹកដល់ហើយ។ អរគុណដែលបានគាំទ្រ!",
  cancelled: "❌ ការបញ្ជាទិញ #{no} ត្រូវបានបោះបង់។ សូមទាក់ទងហាង បើមានសំណួរ។",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const botToken = Deno.env.get("BOT_TOKEN");
  if (!botToken) return json({ error: "BOT_TOKEN missing" }, 500);

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  // who is calling? must be an active admin
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: who } = await db.auth.getUser(token);
  if (!who?.user) return json({ error: "Sign in first" }, 401);
  const { data: prof } = await db.from("profiles").select("role,active").eq("id", who.user.id).maybeSingle();
  if (!prof || prof.role !== "admin" || !prof.active) return json({ error: "Admins only" }, 403);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }

  const send = async (chatId: number | string, text: string) => {
    const r = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML" }),
    });
    const j = await r.json().catch(() => null);
    // a customer who blocked the bot is not an error for the admin
    if (!j?.ok) console.log("send failed", JSON.stringify({ chat: chatId, err: j?.description }));
    return !!j?.ok;
  };

  if (body.kind === "order_status" || body.kind === "payment_paid") {
    const { data: o } = await db.from("orders").select("order_no,status,payment_status,total,tg_user_id").eq("id", String(body.order_id || "")).maybeSingle();
    if (!o) return json({ error: "Order not found" }, 404);
    let text = "";
    if (body.kind === "payment_paid") {
      if (o.payment_status !== "paid") return json({ ok: false, skipped: "not paid" });
      text = `💳 បានទទួលការបង់ប្រាក់ ${money(o.total)} សម្រាប់ការបញ្ជាទិញ #${o.order_no}។ អរគុណ!`;
    } else {
      const t = STATUS_TEXT[o.status];
      if (!t) return json({ ok: false, skipped: "no message for status" });
      text = t.replace("{no}", String(o.order_no));
    }
    return json({ ok: await send(o.tg_user_id, esc(text)) });
  }

  if (body.kind === "dealer_decision") {
    const { data: c } = await db.from("customers").select("tg_user_id,dealer_status,shop_name").eq("tg_user_id", Number(body.tg_user_id)).maybeSingle();
    if (!c) return json({ error: "Customer not found" }, 404);
    const text = c.dealer_status === "approved"
      ? `🤝 សំណើ Dealer សម្រាប់ហាង <b>${esc(c.shop_name)}</b> ត្រូវបានអនុម័ត! បើក App ម្តងទៀតដើម្បីឃើញតម្លៃ Dealer។`
      : c.dealer_status === "rejected"
      ? `សូមអភ័យទោស សំណើ Dealer សម្រាប់ហាង <b>${esc(c.shop_name)}</b> មិនត្រូវបានអនុម័តទេ។ អ្នកនៅតែអាចទិញក្នុងតម្លៃធម្មតាបាន។`
      : "";
    if (!text) return json({ ok: false, skipped: "no decision" });
    return json({ ok: await send(c.tg_user_id, text) });
  }

  return json({ error: "Unknown kind" }, 400);
});
