// Supabase Edge Function: shopify-order-webhook
// Riceve i webhook "orders/create" da Shopify e scala le scorte nel gestionale
// in TEMPO REALE (anche a negozio chiuso). Verifica la firma HMAC, poi per ogni
// articolo dell'ordine registra la vendita e scala qty/sold del prodotto collegato.
//
// AVVISO EMAIL (novembre 2026): se un articolo ordinato online
//  - nel gestionale ha scorta insufficiente (es. 0), oppure
//  - non e' collegato a nessun prodotto del gestionale,
// manda un'email ad ALERT_EMAIL tramite Resend (secret RESEND_API_KEY).
// Senza RESEND_API_KEY l'ordine viene registrato lo stesso, solo senza email.
//
// DEPLOY: "Verify JWT" DEVE essere SPENTO (Shopify non manda il JWT Supabase).
// Secret: SHOPIFY_SECRET (client secret), RESEND_API_KEY (facoltativo),
// ALERT_EMAIL (facoltativo, default alex.andreuw@gmail.com).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SHOPIFY_SECRET = Deno.env.get("SHOPIFY_SECRET") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const ALERT_EMAIL = Deno.env.get("ALERT_EMAIL") ?? "alex.andreuw@gmail.com";
const ALERT_FROM = Deno.env.get("ALERT_FROM") ?? "Gestionale SAHA <onboarding@resend.dev>";

// Verifica la firma HMAC-SHA256 del corpo grezzo con il client secret dell'app.
async function verifyHmac(rawBody: string, hmacHeader: string): Promise<boolean> {
  if (!hmacHeader || !SHOPIFY_SECRET) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SHOPIFY_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const digest = btoa(String.fromCharCode(...new Uint8Array(sig)));
  // confronto a lunghezza costante
  if (digest.length !== hmacHeader.length) return false;
  let diff = 0;
  for (let i = 0; i < digest.length; i++) diff |= digest.charCodeAt(i) ^ hmacHeader.charCodeAt(i);
  return diff === 0;
}

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

async function sendAlert(order: any, problems: { title: string; qty: number; why: string }[]) {
  if (!RESEND_API_KEY || !problems.length) return;
  const name = order.name || ("#" + order.id);
  const rows = problems.map((p) =>
    `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee;">${esc(p.title)}</td>` +
    `<td style="padding:6px 10px;border-bottom:1px solid #eee;">${p.qty}</td>` +
    `<td style="padding:6px 10px;border-bottom:1px solid #eee;color:#b03a2e;">${esc(p.why)}</td></tr>`
  ).join("");
  const html =
    `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222;">` +
    `<p><strong>Ordine online ${esc(name)}</strong> con articoli che il gestionale non ha in scorta.</p>` +
    `<table style="border-collapse:collapse;margin:10px 0;"><tr>` +
    `<th style="text-align:left;padding:6px 10px;background:#f5ecd7;">Prodotto</th>` +
    `<th style="text-align:left;padding:6px 10px;background:#f5ecd7;">Q.tà</th>` +
    `<th style="text-align:left;padding:6px 10px;background:#f5ecd7;">Problema</th></tr>${rows}</table>` +
    `<p>Controlla in negozio se il prodotto c'è. Se non c'è: rimborso da Shopify <strong>senza</strong> rimettere l'articolo in magazzino.</p>` +
    `<p style="color:#888;font-size:12px;">Cliente: ${esc(order.customer?.first_name ?? "")} ${esc(order.customer?.last_name ?? "")} · Totale €${esc(order.total_price)}</p>` +
    `</div>`;
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: ALERT_FROM,
        to: [ALERT_EMAIL],
        subject: `⚠️ SAHA: ordine ${name} senza scorta nel gestionale`,
        html,
      }),
    });
    if (!r.ok) console.log("Resend errore", r.status, await r.text());
  } catch (e) {
    console.log("Resend eccezione", (e as Error).message);
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok", { status: 200 });

  const raw = await req.text();
  const hmac = req.headers.get("X-Shopify-Hmac-Sha256") ?? "";
  if (!(await verifyHmac(raw, hmac))) {
    return new Response("unauthorized", { status: 401 });
  }

  let order: any;
  try { order = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }

  const sb = createClient(SUPABASE_URL, SERVICE_KEY);
  const orderId = String(order.id ?? "");
  if (!orderId) return new Response("no id", { status: 200 });

  // ── Filtri "è una vendita vera?" (coerenti con la sync del gestionale) ──
  // 1) Ordine di TEST (modalità test / Bogus Gateway): risulta paid ma NON è reale.
  if (order.test === true) return new Response("test order ignored", { status: 200 });
  // 2) Ordine annullato: non registrare.
  if (order.cancelled_at) return new Response("cancelled ignored", { status: 200 });
  // 3) Solo ordini realmente pagati (un COD/pending verrà preso quando diventa paid).
  if (order.financial_status !== "paid") return new Response("not paid, skip", { status: 200 });

  // 4) Ordine che il capo ha eliminato dal gestionale → non re-importarlo.
  try {
    const { data: ign } = await sb
      .from("shopify_ignored_orders").select("order_id").eq("order_id", orderId).limit(1);
    if (ign && ign.length) return new Response("ignored", { status: 200 });
  } catch (_) { /* tabella non ancora creata: prosegui */ }

  // Dedup: se l'ordine è già stato registrato, non scalare due volte.
  // Un ordine genera PIÙ righe sales (una per articolo): NON usare .maybeSingle()
  // (darebbe errore con >1 riga → existing null → doppio scalo delle scorte).
  const { data: existing } = await sb
    .from("sales").select("id").eq("shopify_order_id", orderId).limit(1);
  if (existing && existing.length) return new Response("duplicate", { status: 200 });

  const problems: { title: string; qty: number; why: string }[] = [];

  for (const item of (order.line_items ?? [])) {
    const qty = Number(item.quantity) || 0;
    // Trovo prima il prodotto collegato: così salvo product_id nella vendita
    // (serve al calcolo costo/guadagno e a far tornare la scorta se la si elimina)
    // e scalo la scorta.
    let prod: any = null;
    if (item.variant_id) {
      const { data: prods } = await sb
        .from("products").select("id,name,qty,sold")
        .eq("shopify_variant_id", String(item.variant_id)).limit(1);
      prod = prods && prods[0];
    }
    await sb.from("sales").insert({
      product_name: item.title,
      brand: item.vendor ?? "",
      qty: qty,
      price: parseFloat(item.price),
      total: parseFloat(item.price) * qty,
      channel: "shopify",
      user_name: "Shopify (webhook)",
      shopify_order_id: orderId,
      ...(prod ? { product_id: prod.id } : {}),
    });
    if (prod) {
      const before = Number(prod.qty) || 0;
      if (before < qty) {
        problems.push({ title: item.title, qty, why: `nel gestionale ne risultano ${before}` });
      }
      await sb.from("products").update({
        qty: Math.max(0, before - qty),
        sold: (prod.sold || 0) + qty,
      }).eq("id", prod.id);
    } else {
      problems.push({ title: item.title, qty, why: "prodotto non collegato al gestionale" });
    }
  }

  if (problems.length) {
    try {
      await sb.from("activity_log").insert({
        user_name: "Shopify (webhook)", ruolo: "sistema", page: "shopify",
        action: `Ordine online ${order.name ?? orderId} senza scorta nel gestionale`,
        details: problems.map((p) => `${p.title} ×${p.qty} (${p.why})`).join("; ").slice(0, 1000),
      });
    } catch (_) { /* il log non deve bloccare */ }
    await sendAlert(order, problems);
  }

  return new Response("ok", { status: 200 });
});
