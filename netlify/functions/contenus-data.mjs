// Fonction serveur — Contenus : stockage des contenus et du texte de leurs documents.
// Stockage : Netlify Blobs (natif, aucune base de données externe), magasin « contenus ».
//
//   GET  ?liste=1                       -> { contenus: [fiches, de la plus récente à la plus ancienne] }
//   GET  ?passage=<id>&doc=<doc>&n=<n>  -> { nom, repere, texte }   le passage cité par le bot
//   GET  ?fichier=<id>&doc=<doc>&k=<k>  -> octets du k-ième morceau (1 Mo) du PDF d'origine
//   POST ?fichier=<id>&doc=<doc>&k=<k>  -> dépose ce morceau (corps binaire)
//   POST { action: "texte", id, doc, partie, sections: [{ l, t }] }  -> dépose un morceau de document
//   POST { action: "enregistrer", id, version, nom, description, prompt, docs }  -> crée ou met à jour
//   POST { action: "supprimer", id }                                 -> supprime le contenu et ses textes
//
// Rangement :
//   fiche/<id>                    nom, description, prompt du bot, liste des documents
//   texte/<id>/<doc>/<partie>     texte extrait dans le navigateur, découpé en passages
//   fichier/<id>/<doc>/<k>        PDF d'origine, en morceaux de 1 Mo (Netlify limite la taille
//                                 des envois), pour afficher la vraie page citée
//   presentation/<id>             résumé et questions proposées (écrits par contenus-ai.mjs)
//
// Seuls les PDF sont conservés en entier. Pour les autres formats (Word, Excel…), seul le texte l'est.
// La fiche est écrite en dernier : un contenu dont l'envoi a échoué n'apparaît pas dans la liste.
//
// Code d'accès facultatif : si la variable d'environnement Netlify CONTENUS_CODE existe,
// chaque appel doit fournir ce code. Sans elle, l'outil est ouvert à qui peut ouvrir le site.
import { getStore } from "@netlify/blobs";
import { createHash, timingSafeEqual } from "node:crypto";

const ID_OK = /^ct-[a-z0-9]{8,40}$/;
const DOC_OK = /^d-[a-z0-9]{6,40}$/;
const MAX_DOCS = 60;
const MORCEAU = 1048576;           // octets : doit rester identique à MORCEAU dans contenus.html
const MAX_OCTETS = 80000000;       // par PDF
const MAX_CAR = 8000000;           // caractères de texte par contenu (environ 3 000 pages)

const H = { "content-type": "application/json", "cache-control": "no-store" };
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: H });
const str = (v, max) => String(v == null ? "" : v).slice(0, max);
const entier = (v, max) => Math.max(0, Math.min(max, parseInt(v, 10) || 0));
const cle = (id, doc, partie) => "texte/" + id + "/" + doc + "/" + String(partie).padStart(4, "0");
const cleF = (id, doc, k) => "fichier/" + id + "/" + doc + "/" + String(k).padStart(4, "0");

function codeRefuse(req) {
  const attendu = process.env.CONTENUS_CODE;
  if (!attendu) return false;
  let recu = "";
  try { recu = decodeURIComponent(req.headers.get("x-code") || ""); } catch (e) {}
  const h = (s) => createHash("sha256").update(s).digest();
  return !timingSafeEqual(h(attendu), h(recu));
}

export default async (req) => {
  if (codeRefuse(req)) return json({ error: "code", message: "Code d'accès requis." }, 401);
  const store = getStore({ name: "contenus", consistency: "strong" });
  const q = new URL(req.url).searchParams;

  // ---------- PDF d'origine, morceau par morceau ----------
  if (q.get("fichier")) {
    const id = q.get("fichier"), doc = q.get("doc") || "", k = entier(q.get("k"), 9999);
    if (!ID_OK.test(id) || !DOC_OK.test(doc)) return json({ error: "fichier invalide" }, 400);
    try {
      if (req.method === "GET") {
        const b = await store.get(cleF(id, doc, k), { type: "arrayBuffer" });
        if (!b) return json({ error: "Le PDF d'origine est introuvable." }, 404);
        return new Response(b, { headers: { "content-type": "application/octet-stream", "cache-control": "private, max-age=3600" } });
      }
      if (req.method === "POST") {
        const b = await req.arrayBuffer();
        if (!b.byteLength || b.byteLength > MORCEAU || k * MORCEAU >= MAX_OCTETS) return json({ error: "morceau invalide" }, 400);
        await store.set(cleF(id, doc, k), b);
        return json({ ok: true });
      }
    } catch (e) { return json({ error: "stockage indisponible" }, 500); }
  }

  if (req.method === "GET") {
    try {
      if (q.get("passage")) {
        const id = q.get("passage"), doc = q.get("doc") || "", n = entier(q.get("n"), 1e6);
        if (!ID_OK.test(id) || !DOC_OK.test(doc) || !n) return json({ error: "passage invalide" }, 400);
        const { blobs } = await store.list({ prefix: "texte/" + id + "/" + doc + "/" });
        let vu = 0;
        for (const b of blobs.sort((a, z) => a.key.localeCompare(z.key))) {
          const p = await store.get(b.key, { type: "json" });
          if (n <= vu + p.sections.length) {
            const s = p.sections[n - 1 - vu];
            return json({ repere: s.l, texte: s.t });
          }
          vu += p.sections.length;
        }
        return json({ error: "passage introuvable" }, 404);
      }
      const [fiches, pres] = await Promise.all(["fiche/", "presentation/"].map(async (prefix) => {
        const { blobs } = await store.list({ prefix });
        return Promise.all(blobs.map(b => store.get(b.key, { type: "json" })));
      }));
      const parId = {};
      pres.filter(Boolean).forEach(p => { parId[p.id] = p; });
      const contenus = fiches.filter(Boolean)
        .map(f => ({ ...f, resume: (parId[f.id] || {}).resume || "", questions: (parId[f.id] || {}).questions || [] }))
        .sort((a, b) => String(b.cree).localeCompare(String(a.cree)));
      return json({ contenus });
    } catch (e) {
      return json({ error: "stockage indisponible" }, 500);
    }
  }

  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405);

  let body = {};
  try { body = await req.json(); } catch (e) { return json({ error: "corps illisible" }, 400); }
  const id = String(body.id || "");
  if (!ID_OK.test(id)) return json({ error: "identifiant invalide" }, 400);

  try {
    // ---------- un morceau de document ----------
    if (body.action === "texte") {
      const doc = String(body.doc || "");
      if (!DOC_OK.test(doc)) return json({ error: "document invalide" }, 400);
      const sections = (Array.isArray(body.sections) ? body.sections : [])
        .map(s => ({ l: str(s && s.l, 160), t: str(s && s.t, 20000) }));
      if (!sections.length) return json({ error: "document vide" }, 400);
      await store.setJSON(cle(id, doc, entier(body.partie, 9999)), { sections });
      return json({ ok: true });
    }

    // ---------- suppression ----------
    if (body.action === "supprimer") {
      await store.delete("fiche/" + id);        // d'abord la fiche : le contenu disparaît de la liste
      await store.delete("presentation/" + id);
      const blobs = (await Promise.all(["texte/", "fichier/"].map(p => store.list({ prefix: p + id + "/" })))).flatMap(l => l.blobs);
      await Promise.all(blobs.map(b => store.delete(b.key)));
      return json({ ok: true });
    }

    // ---------- création ou mise à jour ----------
    if (body.action === "enregistrer") {
      const nom = str(body.nom, 120).trim();
      if (!nom) return json({ error: "Donnez un nom au contenu." }, 400);
      const docs = (Array.isArray(body.docs) ? body.docs : []).map(d => ({
        id: String((d && d.id) || ""), nom: str(d && d.nom, 200), type: str(d && d.type, 10),
        parties: entier(d && d.parties, 9999), sections: entier(d && d.sections, 1e6), car: entier(d && d.car, 1e9),
        pages: entier(d && d.pages, 1e6), scannees: entier(d && d.scannees, 1e6), octets: entier(d && d.octets, MAX_OCTETS),
        manque: (Array.isArray(d && d.manque) ? d.manque : []).map(x => entier(x, 1e6)).slice(0, 500)
      }));
      if (!docs.length || docs.some(d => !DOC_OK.test(d.id) || !d.parties)) return json({ error: "Ajoutez au moins un document lisible." }, 400);
      if (docs.length > MAX_DOCS) return json({ error: "Pas plus de " + MAX_DOCS + " documents par contenu." }, 413);
      const car = docs.reduce((s, d) => s + d.car, 0);
      if (car > MAX_CAR) return json({ error: "Contenu trop volumineux : répartissez les documents en plusieurs contenus." }, 413);

      const avant = await store.get("fiche/" + id, { type: "json" });
      if (avant ? avant.version !== Number(body.version) : Number(body.version) > 0) {
        return json({ error: "conflit", message: "Ce contenu a été modifié ou supprimé depuis un autre poste." }, 409);
      }
      // Tous les morceaux annoncés sont bien arrivés ?
      const blobs = (await Promise.all(["texte/", "fichier/"].map(p => store.list({ prefix: p + id + "/" })))).flatMap(l => l.blobs);
      const presents = new Set(blobs.map(b => b.key));
      const attendus = new Set(docs.flatMap(d => [
        ...Array.from({ length: d.parties }, (_, k) => cle(id, d.id, k)),
        ...Array.from({ length: Math.ceil(d.octets / MORCEAU) }, (_, k) => cleF(id, d.id, k))]));
      for (const k of attendus) if (!presents.has(k)) return json({ error: "Un document n'est pas arrivé en entier. Réessayez." }, 422);

      const maintenant = new Date().toISOString();
      const fiche = { id, nom, description: str(body.description, 600).trim(), prompt: str(body.prompt, 8000).trim(),
                      docs, car, version: (avant ? avant.version : 0) + 1, cree: avant ? avant.cree : maintenant, maj: maintenant };
      await store.setJSON("fiche/" + id, fiche);
      // Textes et fichiers des documents retirés
      await Promise.all([...presents].filter(k => !attendus.has(k)).map(k => store.delete(k)));
      return json({ ok: true, fiche });
    }

    return json({ error: "action inconnue" }, 400);
  } catch (e) {
    return json({ error: "stockage indisponible" }, 500);
  }
};
