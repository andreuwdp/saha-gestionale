// Supabase Edge Function: shopify-auto-sync
// Gira da sola ogni 15 minuti (pg_cron). Regola: COMANDA IL GESTIONALE.
//  - Prodotti collegati (products.shopify_variant_id): se la scorta "disponibile"
//    su Shopify e' diversa da quella del gestionale, la porta uguale al gestionale.
//  - Prodotti del sito NON collegati al gestionale (attivi o bozza): scorta online
//    portata a 0 finche' qualcuno non li collega (dal 30/11/2026, scelta di Alex).
//  - Varianti con "continua a vendere quando esaurito" o con scorta non tracciata:
//    solo SEGNALATE (vendono senza limiti), non modificate.
//  - Salta i prodotti con un ordine online appena arrivato e non ancora registrato
//    dal webhook, per non rimettere in vendita un pezzo appena venduto.
// Ogni giro lascia un riepilogo nella tabella sync_runs (letto dalla sezione
// "Controllo Shopify" del gestionale).
// Chiamata: POST { "dry_run": true } per vedere cosa farebbe senza toccare nulla.
// Secret usati (gia' presenti): SHOPIFY_STORE, SHOPIFY_API_KEY, SHOPIFY_SECRET
// (o SHOPIFY_TOKEN). SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY sono automatici.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const API_VERSION = "2024-10";
const STORE = Deno.env.get("SHOPIFY_STORE") ?? "";
const sb = createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "");

let cachedToken = "";
let cachedExp = 0;
async function getToken(): Promise<string> {
  const now = Date.now();
  if (cachedToken && now < cachedExp - 60000) return cachedToken;
  const id = Deno.env.get("SHOPIFY_API_KEY");
  const secret = Deno.env.get("SHOPIFY_SECRET");
  if (id && secret) {
    const r = await fetch(`https://${STORE}.myshopify.com/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.access_token) throw new Error("token Shopify non ottenuto (" + r.status + ")");
    cachedToken = data.access_token;
    cachedExp = now + (data.expires_in ? data.expires_in * 1000 : 3600000);
    return cachedToken;
  }
  const direct = Deno.env.get("SHOPIFY_TOKEN");
  if (direct) return direct;
  throw new Error("mancano i secret Shopify");
}

async function shopify(path: string, method = "GET", body?: unknown, retry = 0): Promise<any> {
  const token = await getToken();
  const r = await fetch(`https://${STORE}.myshopify.com/admin/api/${API_VERSION}/${path}`, {
    method,
    headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 429 && retry < 5) {
    await new Promise((res) => setTimeout(res, 1500 * (retry + 1)));
    return shopify(path, method, body, retry + 1);
  }
  const text = await r.text();
  if (!r.ok) throw new Error(`Shopify ${method} ${path.split("?")[0]} → ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

async function fetchAllProducts(): Promise<any[]> {
  let all: any[] = [];
  let sinceId = 0;
  for (let page = 0; page < 40; page++) {
    const d = await shopify(`products.json?limit=250&since_id=${sinceId}&fields=id,title,status,product_type,variants`);
    const batch = d.products ?? [];
    all = all.concat(batch);
    if (batch.length < 250) break;
    sinceId = batch[batch.length - 1].id;
  }
  return all;
}

Deno.serve(async (req) => {
  const started = Date.now();
  let dryRun = false;
  let source = "cron";
  try {
    const b = await req.json();
    dryRun = b?.dry_run === true;
    if (typeof b?.source === "string") source = b.source.slice(0, 30);
  } catch (_) { /* nessun body: giro normale */ }

  const fixed: any[] = [];
  const errors: string[] = [];
  let unlinked: any[] = [];
  let skipped: any[] = [];
  let broken: any[] = [];
  const zeroed: any[] = [];
  const sellsUnlimited: any[] = [];
  let checked = 0;

  try {
    if (!STORE) throw new Error("secret SHOPIFY_STORE mancante");

    // 1) Dati
    const [shopProducts, gestRes, locRes] = await Promise.all([
      fetchAllProducts(),
      sb.from("products").select("id,name,qty,shopify_variant_id"),
      shopify("locations.json"),
    ]);
    if (gestRes.error) throw new Error("lettura prodotti: " + gestRes.error.message);
    const locations = (locRes.locations ?? []).filter((l: any) => l.active !== false);
    if (locations.length !== 1) {
      // Con piu' sedi non so a quale assegnare la scorta: meglio non toccare nulla.
      throw new Error(`trovate ${locations.length} sedi Shopify attive: sync sospesa (serve 1 sola sede)`);
    }
    const locationId = locations[0].id;

    // 2) Ordini online degli ultimi 30 minuti non ancora registrati nel gestionale:
    //    i loro prodotti si saltano in questo giro (il webhook deve ancora scalarli).
    const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const recent = await shopify(`orders.json?status=any&created_at_min=${encodeURIComponent(since)}&fields=id,line_items&limit=250`);
    const recentIds = (recent.orders ?? []).map((o: any) => String(o.id));
    const pendingVariants = new Set<string>();
    if (recentIds.length) {
      const { data: done } = await sb.from("sales").select("shopify_order_id").in("shopify_order_id", recentIds);
      const doneSet = new Set((done ?? []).map((r: any) => String(r.shopify_order_id)));
      for (const o of recent.orders ?? []) {
        if (doneSet.has(String(o.id))) continue;
        for (const li of o.line_items ?? []) if (li.variant_id) pendingVariants.add(String(li.variant_id));
      }
    }

    // 3) Confronto
    const gestByVariant = new Map<string, any>();
    for (const g of gestRes.data ?? []) if (g.shopify_variant_id) gestByVariant.set(String(g.shopify_variant_id), g);

    // Collegamenti rotti: prodotti del gestionale collegati a una variante che sul sito non esiste piu'
    const shopVariantIds = new Set<string>();
    for (const p of shopProducts) for (const v of p.variants ?? []) shopVariantIds.add(String(v.id));
    for (const g of gestRes.data ?? []) {
      if (g.shopify_variant_id && !shopVariantIds.has(String(g.shopify_variant_id))) broken.push({ id: g.id, name: g.name, qty: g.qty });
    }

    for (const p of shopProducts) {
      if (p.status === "archived") continue;
      if (/gift\s*card|carta regalo|buono regalo/i.test(String(p.product_type || "") + " " + String(p.title || ""))) continue;
      for (const v of p.variants ?? []) {
        const vid = String(v.id);
        const g = gestByVariant.get(vid);
        const tracked = v.inventory_management === "shopify";
        const have = Number(v.inventory_quantity) || 0;

        // Vende anche a scorta 0 (opzione attiva o scorta non tracciata): solo segnalato.
        if (v.inventory_policy === "continue" || !tracked) {
          sellsUnlimited.push({ product_id: String(p.id), title: p.title, motivo: !tracked ? "scorta non tracciata" : "continua a vendere se esaurito", collegato: !!g });
        }

        if (!g) {
          // Non collegato: deve risultare 0 online finche' non viene collegato al gestionale.
          if (tracked && have !== 0) {
            if (have > 0) unlinked.push({ product_id: String(p.id), title: p.title, qty: have, status: p.status });
            if (dryRun) { zeroed.push({ product_id: String(p.id), title: p.title, from: have, dry: true }); continue; }
            try {
              await shopify("inventory_levels/set.json", "POST", { location_id: locationId, inventory_item_id: v.inventory_item_id, available: 0 });
              zeroed.push({ product_id: String(p.id), title: p.title, from: have });
            } catch (e) { errors.push(`${p.title} (azzeramento): ${(e as Error).message}`); }
          }
          continue;
        }
        if (!tracked) continue; // scorta non tracciata: segnalata sopra, non si tocca
        checked++;
        const want = Math.max(0, Math.round(Number(g.qty) || 0));
        if (want === have) continue;
        if (pendingVariants.has(vid)) { skipped.push({ name: g.name, reason: "ordine online in arrivo" }); continue; }
        if (dryRun) { fixed.push({ id: g.id, name: g.name, from: have, to: want, dry: true }); continue; }
        try {
          await shopify("inventory_levels/set.json", "POST", {
            location_id: locationId, inventory_item_id: v.inventory_item_id, available: want,
          });
          fixed.push({ id: g.id, name: g.name, from: have, to: want });
        } catch (e) {
          errors.push(`${g.name}: ${(e as Error).message}`);
        }
      }
    }
  } catch (e) {
    errors.push((e as Error).message);
  }

  unlinked.sort((a, b) => b.qty - a.qty);
  const summary = {
    dry_run: dryRun, source, checked, fixed_count: fixed.length, unlinked_count: unlinked.length,
    broken_count: broken.length, zeroed_count: zeroed.length, fixed, unlinked, broken, zeroed, policy_fixed: sellsUnlimited, skipped, errors, ms: Date.now() - started,
  };

  if (!dryRun) {
    await sb.from("sync_runs").insert({
      source, checked, fixed_count: fixed.length, unlinked_count: unlinked.length,
      fixed, unlinked, skipped, errors, ms: summary.ms, broken, broken_count: broken.length,
      zeroed, zeroed_count: zeroed.length, policy_fixed: sellsUnlimited,
    });
    if (zeroed.length) {
      await sb.from("activity_log").insert({
        user_name: "Sync automatica", ruolo: "sistema", page: "shopify",
        action: `Sync automatica: ${zeroed.length} prodotti non collegati messi a 0 online`,
        details: zeroed.map((z) => `${z.title} (${z.from}→0)`).join("; ").slice(0, 1000),
      });
    }
    if (fixed.length) {
      await sb.from("activity_log").insert({
        user_name: "Sync automatica", ruolo: "sistema", page: "shopify",
        action: `Sync automatica: ${fixed.length} scorte corrette su Shopify`,
        details: fixed.map((f) => `${f.name} ${f.from}→${f.to}`).join("; ").slice(0, 1000),
      });
    }
  }

  return new Response(JSON.stringify(summary), {
    status: errors.length && !fixed.length && !checked ? 500 : 200,
    headers: { "Content-Type": "application/json" },
  });
});
