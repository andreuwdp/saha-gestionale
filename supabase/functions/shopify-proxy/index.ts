// Supabase Edge Function: shopify-proxy
// Ponte tra il gestionale (browser) e l'Admin API di Shopify: il token Shopify
// resta sul server e non arriva mai al browser.
//
// SICUREZZA (30/11/2026): accetta SOLO utenti che hanno fatto l'accesso al
// gestionale e hanno un profilo. La chiave pubblica (anon) da sola NON basta piu'.
//  - capo / editor: tutte le chiamate.
//  - dipendente: letture (GET) e invio scorte (POST inventory_levels/set.json),
//    cioe' solo quello che serve alle vendite in negozio.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const API_VERSION = "2024-10";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

const admin = createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "");

// Ritorna il ruolo dell'utente collegato, oppure null se non e' un utente del gestionale.
async function getRole(req: Request): Promise<string | null> {
  const auth = req.headers.get("Authorization") ?? "";
  const jwt = auth.replace(/^Bearer\s+/i, "").trim();
  if (!jwt) return null;
  const { data, error } = await admin.auth.getUser(jwt); // la chiave anon non e' un utente: fallisce
  if (error || !data?.user) return null;
  const { data: prof } = await admin.from("profiles").select("ruolo").eq("id", data.user.id).limit(1);
  const ruolo = prof && prof[0] && prof[0].ruolo;
  return ruolo ? String(ruolo) : null;
}

let cachedToken: string | null = null;
let cachedExp = 0;

async function getAccessToken(store: string) {
  const now = Date.now();
  if (cachedToken && now < cachedExp - 60000) return cachedToken;

  const id = Deno.env.get("SHOPIFY_API_KEY");
  const secret = Deno.env.get("SHOPIFY_SECRET");

  if (id && secret) {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: id,
      client_secret: secret,
    });
    const r = await fetch(`https://${store}.myshopify.com/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const t = await r.text();
    let data: any;
    try { data = JSON.parse(t); } catch { data = {}; }
    if (!r.ok || !data.access_token) {
      throw new Error("Client credentials fallito (" + r.status + ")");
    }
    cachedToken = data.access_token;
    cachedExp = now + (data.expires_in ? data.expires_in * 1000 : 3600000);
    return cachedToken;
  }

  const direct = Deno.env.get("SHOPIFY_TOKEN");
  if (direct) return direct;

  throw new Error("Mancano i secret SHOPIFY_API_KEY/SHOPIFY_SECRET (o SHOPIFY_TOKEN).");
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const ruolo = await getRole(req);
    if (!ruolo) return json({ error: "Accesso negato: serve l'accesso al gestionale." }, 401);

    const STORE = Deno.env.get("SHOPIFY_STORE");
    if (!STORE) return json({ error: "Secret SHOPIFY_STORE mancante." }, 500);

    const { path, method, body } = await req.json().catch(() => ({}));
    if (!path || typeof path !== "string" || path.includes("..") || path.startsWith("http")) {
      return json({ error: "Parametro 'path' non valido." }, 400);
    }
    const m = String(method || "GET").toUpperCase();
    const clean = path.replace(/^\/+/, "");

    if (ruolo !== "capo" && ruolo !== "editor") {
      const okForStaff = m === "GET" || (m === "POST" && clean.startsWith("inventory_levels/set.json"));
      if (!okForStaff) return json({ error: "Operazione riservata a capo/editor." }, 403);
    }

    const token = await getAccessToken(STORE);
    const url = `https://${STORE}.myshopify.com/admin/api/${API_VERSION}/${clean}`;

    const shopifyRes = await fetch(url, {
      method: m,
      headers: { "X-Shopify-Access-Token": token!, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });

    const text = await shopifyRes.text();
    return new Response(text, {
      status: shopifyRes.status,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
