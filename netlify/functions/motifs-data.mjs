// Fonction serveur — Motifs d'appel : historique partagé des mois analysés.
// Stockage : Netlify Blobs (natif, aucune base de données externe).
//
//   GET  ?index=1             -> { mois: [{ key, label, savedAt, source, sig, aside, agg }], exclusions: [...] }
//   GET  ?mois=AAAA-MM        -> { key, raw: [{ t, c }] }   verbatims nettoyés du mois, dédoublonnés
//   POST { action: "save", key, label, source, savedAt, sig, aside, agg, raw }  -> crée ou remplace le mois
//   POST { action: "delete", key }                                             -> supprime le mois
//   POST { action: "exclusions", exclusions: [...] }                           -> remplace la liste commune
//
// Le résumé (agg) et les verbatims (raw) sont rangés à part : l'index ne charge
// que les résumés, les verbatims ne sont lus que quand on en a besoin.
//
// N'y entrent que des listes déjà nettoyées par l'outil : marqueurs du bot retirés,
// verbatims ressemblant à des données personnelles mis de côté, numéros et emails
// masqués. Garde-fou : un verbatim contenant encore une adresse email ou une longue
// suite de chiffres fait refuser l'enregistrement.
import { getStore } from "@netlify/blobs";

const KEY_OK = /^20\d{2}-(0[1-9]|1[0-2])$/;
const MAX_ITEMS = 150000;          // formulations distinctes par mois
const MAX_TEXT = 2000;             // caractères par verbatim
const MAX_AGG = 1500000;           // octets du résumé
const EMAIL = /\S+@\S+\.\S+/;
const DIGITS = /(\d[\s.]?){6,}/;

const H = { "content-type": "application/json", "cache-control": "no-store" };
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: H });
const str = (v, max) => String(v == null ? "" : v).slice(0, max);

export default async (req) => {
  const store = getStore({ name: "motifs", consistency: "strong" });
  const q = new URL(req.url).searchParams;

  if (req.method === "GET") {
    try {
      if (q.get("mois")) {
        const key = q.get("mois");
        if (!KEY_OK.test(key)) return json({ error: "mois invalide" }, 400);
        const rec = await store.get("raw/" + key, { type: "json" });
        return rec ? json(rec) : json({ error: "mois introuvable" }, 404);
      }
      // Index : tous les résumés, lus un par un (pas d'index commun à tenir à jour,
      // donc pas de risque que deux enregistrements simultanés se marchent dessus).
      const { blobs } = await store.list({ prefix: "agg/" });
      const mois = (await Promise.all(blobs.map(b => store.get(b.key, { type: "json" }))))
        .filter(Boolean)
        .sort((a, b) => a.key.localeCompare(b.key));
      const reglages = (await store.get("reglages", { type: "json" })) || {};
      return json({ mois, exclusions: Array.isArray(reglages.exclusions) ? reglages.exclusions : [] });
    } catch (e) {
      return json({ error: "stockage indisponible" }, 500);
    }
  }

  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405);

  let body = {};
  try { body = await req.json(); } catch (e) { return json({ error: "corps illisible" }, 400); }

  try {
    if (body.action === "exclusions") {
      const list = Array.isArray(body.exclusions) ? body.exclusions : [];
      const clean = [...new Set(list.map(x => str(x, 300).trim()).filter(Boolean))].slice(0, 2000);
      await store.setJSON("reglages", { exclusions: clean, updated_at: new Date().toISOString() });
      return json({ ok: true, exclusions: clean });
    }

    const key = String(body.key || "");
    if (!KEY_OK.test(key)) return json({ error: "mois invalide" }, 400);

    if (body.action === "delete") {
      await store.delete("agg/" + key);
      await store.delete("raw/" + key);
      return json({ ok: true });
    }

    if (body.action === "save") {
      const raw = body.raw;
      if (!Array.isArray(raw) || !raw.length) return json({ error: "aucun verbatim" }, 400);
      if (raw.length > MAX_ITEMS) return json({ error: "trop de verbatims pour un mois" }, 413);
      const items = [];
      for (const it of raw) {
        const t = str(it && it.t, MAX_TEXT).trim();
        const c = Math.max(1, Math.min(1e6, parseInt(it && it.c, 10) || 1));
        if (!t) continue;
        if (EMAIL.test(t) || DIGITS.test(t)) {
          return json({ error: "un verbatim contient encore un email ou un numéro non masqué : enregistrement refusé" }, 422);
        }
        items.push({ t, c });
      }
      const agg = body.agg;
      if (!agg || typeof agg !== "object" || typeof agg.n !== "number") return json({ error: "résumé manquant" }, 400);
      if (JSON.stringify(agg).length > MAX_AGG) return json({ error: "résumé trop volumineux" }, 413);

      const meta = {
        key,
        label: str(body.label, 40),
        source: str(body.source, 200),
        savedAt: str(body.savedAt, 40) || new Date().toISOString(),
        sig: str(body.sig, 100),
        aside: Math.max(0, parseInt(body.aside, 10) || 0),
        agg
      };
      // Les verbatims d'abord : si l'écriture échoue, le résumé ne pointe pas dans le vide.
      await store.setJSON("raw/" + key, { key, raw: items });
      await store.setJSON("agg/" + key, meta);
      return json({ ok: true, key });
    }

    return json({ error: "action inconnue" }, 400);
  } catch (e) {
    return json({ error: "stockage indisponible" }, 500);
  }
};
