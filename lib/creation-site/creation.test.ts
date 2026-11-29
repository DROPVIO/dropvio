import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HorsSujetError } from "@/lib/cadre-createur-site";
import { avecTentatives, delaiBackoff, Echeance, estErreurTransitoire } from "./fiabilite";
import { genererHtmlFiable, reparerHtml, RELANCE_CONTINUATION, type AppelFlux, type ModeleGeneration } from "./generation-html";
import { coquillePrete, creerSiteGroupe, creerSiteSeul } from "./orchestrateur";
import { budgetsEchelle, BUDGET_GROUPE, BUDGET_SITE } from "./budgets";
import { creerAvecReprise, fetchFiable } from "./client";

// ─── Faux modèle en flux ───────────────────────────────────────────────────────────────

/** Page HTML d'environ `taille` caractères, CSS et début de body compris. */
export function pageFactice(taille: number): string {
  const debut = `<!DOCTYPE html><html lang="fr"><head><style>:root{--site-accent:#7c3aed}${".c{color:red}".repeat(200)}</style></head><body><nav>Accueil</nav>`;
  const fin = "</body></html>";
  const section = "<section><h2>Bénéfice</h2><p>Texte de la section, phrases courtes.</p></section>";
  let corps = "";
  while (debut.length + corps.length + fin.length < taille) corps += section;
  return debut + corps + fin;
}

type Comportement =
  | { type: "normal" }
  | { type: "erreur"; erreur: unknown; apresCaracteres?: number }
  | { type: "suspendu" } // n'envoie rien (API figée)
  | { type: "markdown" } // enveloppe la réponse dans ``` et s'arrête avant </html>
  | { type: "hors_sujet" };

/** Simule un modèle : premier morceau après `latenceMs`, puis `caracteresParMs`. Continue la page
 *  là où l'historique s'arrête (continuation), respecte le signal et le plafond de caractères. */
function fauxModele(o: { page: string; caracteresParMs: number; latenceMs?: number; plafond?: number; comportements?: Comportement[] }) {
  const appels: { model: string; messages: unknown[] }[] = [];
  const appeler: AppelFlux = ({ modele, messages, signal, surTexte }) =>
    new Promise((resolve, reject) => {
      const n = appels.length;
      appels.push({ model: modele.model, messages });
      const comportement = o.comportements?.[n] ?? { type: "normal" };
      const assistant = messages.find((m) => m.role === "assistant");
      const dejaEcrit = typeof assistant?.content === "string" ? assistant.content.length : 0;
      if (comportement.type === "hors_sujet") return resolve(surTexte("HORS_SUJET") ?? { stopReason: "end_turn" });
      let reste = o.page.slice(dejaEcrit);
      if (comportement.type === "markdown") reste = "```html\n" + o.page.slice(0, o.page.length - 20);
      const plafond = o.plafond ?? Infinity;
      if (comportement.type === "erreur" && !comportement.apresCaracteres) return setTimeout(() => reject(comportement.erreur), 1);
      const t0 = Date.now() + (o.latenceMs ?? 0);
      let envoye = 0;
      const tic = () => {
        if (signal.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (comportement.type === "suspendu") return void setTimeout(tic, 2);
        const cible = Math.min(reste.length, plafond, Math.max(0, Math.floor((Date.now() - t0) * o.caracteresParMs)));
        if (cible > envoye) {
          surTexte(reste.slice(envoye, cible));
          envoye = cible;
        }
        if (comportement.type === "erreur" && envoye >= (comportement.apresCaracteres ?? 0)) return reject(comportement.erreur);
        if (envoye >= Math.min(reste.length, plafond)) {
          return resolve({ stopReason: envoye >= plafond && envoye < reste.length ? "max_tokens" : "end_turn" });
        }
        setTimeout(tic, 2);
      };
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      setTimeout(tic, 1);
    });
  return { appeler, appels };
}

const surcharge = Object.assign(new Error("overloaded"), { status: 529 });
const credit = Object.assign(new Error("Your credit balance is too low"), { status: 400 });

const MODELES: Omit<ModeleGeneration, "budgetMs">[] = [
  { nom: "principal", model: "principal", maxTokens: 24_000 },
  { nom: "secours", model: "secours", maxTokens: 16_000 },
];

/** Échelle des tests de délais : ECHELLE ms de test = 1 s réelle (temps divisé par 1000/ECHELLE).
 *  2 ms par seconde : assez rapide pour les tests, assez lent pour que la gigue des minuteurs
 *  (quelques ms) reste négligeable devant les budgets. */
const ECHELLE = 2;
const s = (secondes: number) => secondes * ECHELLE;
const SITE = budgetsEchelle(BUDGET_SITE, 1_000 / ECHELLE);
const GROUPE = budgetsEchelle(BUDGET_GROUPE, 1_000 / ECHELLE);

// Appel multi-modèles : le premier modèle a sa propre vitesse, le secours la sienne.
function deuxModeles(principal: ReturnType<typeof fauxModele>, secours: ReturnType<typeof fauxModele>): AppelFlux {
  return (p) => (p.modele.model === "secours" ? secours.appeler(p) : principal.appeler(p));
}

const sansAttente = async () => {};

// ─── Fiabilité ─────────────────────────────────────────────────────────────────────────

describe("fiabilité — erreurs transitoires et tentatives", () => {
  it("transitoire : 429, 529, 5xx, coupure, délai ; non transitoire : 400 (crédit), 401, 404", () => {
    for (const s of [408, 429, 500, 502, 503, 529]) assert.ok(estErreurTransitoire({ status: s }), String(s));
    for (const s of [400, 401, 403, 404]) assert.ok(!estErreurTransitoire({ status: s }), String(s));
    assert.ok(estErreurTransitoire({ name: "APIConnectionError" }));
    assert.ok(estErreurTransitoire({ code: "ECONNRESET" }));
    assert.ok(estErreurTransitoire({ message: "fetch failed" }));
    assert.ok(!estErreurTransitoire(new Error("autre")));
  });

  it("tentatives bornées, délai croissant plafonné ; aucune tentative de plus sur erreur définitive", async () => {
    let n = 0;
    const r = await avecTentatives(async () => (++n < 3 ? Promise.reject(surcharge) : "ok"), { attendre: sansAttente });
    assert.equal(r, "ok");
    assert.equal(n, 3);
    n = 0;
    await assert.rejects(avecTentatives(async () => { n++; throw credit; }, { attendre: sansAttente }));
    assert.equal(n, 1);
    assert.ok(delaiBackoff(10, 1_000, 8_000, () => 1) <= 8_000);
  });
});

// ─── Génération du HTML ────────────────────────────────────────────────────────────────

describe("génération — chaque cas aboutit à un site, jamais à un échec sec", () => {
  const page = pageFactice(20_000);

  it("erreur IA transitoire (surcharge 529) : nouvel essai, page complète", async () => {
    const m = fauxModele({ page, caracteresParMs: 2_000, comportements: [{ type: "erreur", erreur: surcharge }] });
    const r = await genererHtmlFiable({ appeler: m.appeler, systeme: "", prompt: "p", modeles: [{ ...MODELES[0], budgetMs: 2_000 }], echeance: new Echeance(3_000), appelMinMs: 5, backoffBaseMs: 1 });
    assert.equal(r?.statut, "ia");
    assert.equal(r?.html, page);
    assert.equal(m.appels.length, 2);
  });

  it("sortie IA invalide (markdown, pas de </html>) : nettoyage puis suite demandée", async () => {
    const m = fauxModele({ page, caracteresParMs: 2_000, comportements: [{ type: "markdown" }] });
    const r = await genererHtmlFiable({ appeler: m.appeler, systeme: "", prompt: "p", modeles: [{ ...MODELES[0], budgetMs: 2_000 }], echeance: new Echeance(3_000), appelMinMs: 5, backoffBaseMs: 1 });
    assert.ok(r && /<\/html>\s*$/.test(r.html));
    assert.ok(!r!.html.startsWith("```"));
    assert.equal((m.appels[1].messages.at(-1) as { content: string }).content, RELANCE_CONTINUATION);
  });

  it("coupure au milieu du flux : la page déjà reçue est gardée, seule la suite est demandée", async () => {
    const m = fauxModele({ page, caracteresParMs: 2_000, comportements: [{ type: "erreur", erreur: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), apresCaracteres: 8_000 }] });
    const r = await genererHtmlFiable({ appeler: m.appeler, systeme: "", prompt: "p", modeles: [{ ...MODELES[0], budgetMs: 2_000 }], echeance: new Echeance(3_000), appelMinMs: 5, backoffBaseMs: 1 });
    assert.equal(r?.html, page);
    const assistant = m.appels[1].messages.find((x) => (x as { role: string }).role === "assistant") as { content: string };
    assert.ok(assistant.content.length >= 8_000); // continuation, pas de nouveau départ
  });

  it("délai dépassé par le modèle principal : le secours continue la page dans le budget", async () => {
    const lent = fauxModele({ page, caracteresParMs: 50 });
    const rapide = fauxModele({ page, caracteresParMs: 2_000 });
    const t0 = Date.now();
    const r = await genererHtmlFiable({
      appeler: deuxModeles(lent, rapide),
      systeme: "",
      prompt: "p",
      modeles: [{ ...MODELES[0], budgetMs: 60 }, { ...MODELES[1], budgetMs: 200 }],
      echeance: new Echeance(400),
      appelMinMs: 5,
      backoffBaseMs: 1,
    });
    assert.equal(r?.statut, "secours");
    assert.equal(r?.html, page);
    assert.ok(Date.now() - t0 < 400);
  });

  it("erreur non transitoire (crédit épuisé) : secours tout de suite, sans attendre", async () => {
    const enPanne = fauxModele({ page, caracteresParMs: 2_000, comportements: [{ type: "erreur", erreur: credit }] });
    const secours = fauxModele({ page, caracteresParMs: 2_000 });
    const r = await genererHtmlFiable({ appeler: deuxModeles(enPanne, secours), systeme: "", prompt: "p", modeles: [{ ...MODELES[0], budgetMs: 1_000 }, { ...MODELES[1], budgetMs: 1_000 }], echeance: new Echeance(2_500), appelMinMs: 5 });
    assert.equal(r?.statut, "secours");
    assert.equal(enPanne.appels.length, 1);
  });

  it("aucun modèle ne termine : fin de document réparée (site créé, statut « repare »)", async () => {
    const lent = fauxModele({ page, caracteresParMs: 100 });
    const r = await genererHtmlFiable({ appeler: lent.appeler, systeme: "", prompt: "p", modeles: [{ ...MODELES[0], budgetMs: 80 }], echeance: new Echeance(100), appelMinMs: 5 });
    assert.equal(r?.statut, "repare");
    assert.ok(/<\/body>\s*<\/html>\s*$/.test(r!.html));
  });

  it("interruption puis reprise : la création repart de la page partielle enregistrée", async () => {
    const m = fauxModele({ page, caracteresParMs: 2_000 });
    const partiel = page.slice(0, 12_000);
    const r = await genererHtmlFiable({ appeler: m.appeler, systeme: "", prompt: "p", modeles: [{ ...MODELES[0], budgetMs: 1_000 }], echeance: new Echeance(2_000), prefixe: partiel, appelMinMs: 5 });
    assert.equal(r?.html, page);
    assert.equal(r?.statut, "secours"); // terminée par reprise
    const assistant = m.appels[0].messages.find((x) => (x as { role: string }).role === "assistant") as { content: string };
    assert.equal(assistant.content, partiel);
  });

  it("prompt hors sujet : refus voulu, transmis tel quel", async () => {
    const m = fauxModele({ page, caracteresParMs: 2_000, comportements: [{ type: "hors_sujet" }] });
    await assert.rejects(
      genererHtmlFiable({ appeler: m.appeler, systeme: "", prompt: "p", modeles: [{ ...MODELES[0], budgetMs: 500 }], echeance: new Echeance(1_000), appelMinMs: 5 }),
      HorsSujetError
    );
  });

  it("réparation : balise coupée retirée, script inachevé retiré, style fermé", () => {
    const r = reparerHtml("<html><head><style>.a{}</style></head><body><p>ok</p><script>var a = 1; if (");
    assert.ok(r && !r.includes("<script") && r.endsWith("</html>"));
    assert.equal(reparerHtml("<html><head><style>.a{color:"), null); // pas de <body> : inexploitable
  });
});

// ─── Orchestration et délais (latences réalistes, temps à l'échelle 1/1000) ─────────────

// Vitesses de référence (par seconde réelle) : principal 70 tokens/s ≈ 245 caractères/s ;
// secours (Haiku) 150 tokens/s ≈ 525 caractères/s ; premier token après 3 s et 1 s.
const PRINCIPAL = { caracteresParMs: 245 / ECHELLE, latenceMs: s(3) };
const SECOURS = { caracteresParMs: 525 / ECHELLE, latenceMs: s(1) };
const PAGE_SITE = pageFactice(63_000); // ≈ 18 000 tokens
const PAGE_GROUPE = pageFactice(70_000); // ≈ 20 000 tokens

function siteSeul(appeler: AppelFlux) {
  return creerSiteSeul<{ accueil: string }>({
    appeler,
    systeme: "",
    prompt: "p",
    modeles: MODELES,
    budgets: SITE,
    libelle: "test-site",
    attendre: sansAttente,
    construire: (h) => ({ html: h, pages: { accueil: h } }),
    secours: () => ({ html: "<html><body>secours</body></html>" }),
  });
}

describe("délais — site seul ≤ 5 min (simulé, latences réalistes)", () => {
  // Suite côté navigateur après la réponse (insertion des images, enregistrement) : 10 s réelles.
  const SUITE_NAVIGATEUR_MS = s(10);

  for (const [cas, principal, secours] of [
    ["vitesse normale", PRINCIPAL, SECOURS],
    ["modèle principal lent (40 tokens/s)", { caracteresParMs: 140 / ECHELLE, latenceMs: s(3) }, SECOURS],
    ["modèle principal figé, secours seul", { ...PRINCIPAL, figé: true }, SECOURS],
  ] as const) {
    it(cas, async () => {
      const t0 = Date.now();
      const p = fauxModele({ page: PAGE_SITE, ...principal, comportements: "figé" in principal ? [{ type: "suspendu" }] : [] });
      const sec = fauxModele({ page: PAGE_SITE, ...secours });
      const site = await siteSeul(deuxModeles(p, sec));
      const total = (Date.now() - t0 + SUITE_NAVIGATEUR_MS) / ECHELLE;
      assert.ok(total <= 300, `${cas} : ${total} s simulées, statut ${site.statut}, ${JSON.stringify(site.mesures)}`);
      assert.notEqual(site.statut, "gabarit");
      assert.ok(/<\/html>\s*$/.test(site.html));
      console.log(`    site seul, ${cas} : ${total.toFixed(0)} s simulées, statut ${site.statut}`);
    });
  }

  it("API indisponible (crédit épuisé) : site de secours immédiat", async () => {
    const enPanne = fauxModele({ page: PAGE_SITE, caracteresParMs: 1, comportements: [{ type: "erreur", erreur: credit }, { type: "erreur", erreur: credit }] });
    const t0 = Date.now();
    const site = await siteSeul(enPanne.appeler);
    assert.equal(site.statut, "gabarit");
    assert.ok(site.html.includes("secours"));
    assert.ok(Date.now() - t0 < s(25));
  });

  it("erreur d'assemblage des pages : site de secours, pas d'erreur", async () => {
    const m = fauxModele({ page: PAGE_SITE, caracteresParMs: 5_000 });
    const site = await creerSiteSeul({
      appeler: m.appeler,
      systeme: "",
      prompt: "p",
      modeles: MODELES,
      budgets: SITE,
      libelle: "test",
      construire: () => {
        throw new Error("découpage impossible");
      },
      secours: () => ({ html: "<html><body>secours</body></html>" }),
    });
    assert.equal(site.statut, "gabarit");
  });
});

describe("délais — groupe (site boutique) ≤ 10 min (simulé), gabarits en parallèle", () => {
  function groupe(appeler: AppelFlux, gabarits: { latenceMs: number; echec?: boolean }) {
    let lanceA = -1;
    const t0 = Date.now();
    const promesse = creerSiteGroupe<{ accueil: string }, string>({
      appeler,
      systeme: "",
      prompt: "p",
      modeles: MODELES,
      budgets: GROUPE,
      libelle: "test-groupe",
      attendre: sansAttente,
      genererGabarits: (_coquille, signal) =>
        new Promise((resolve, reject) => {
          lanceA = Date.now() - t0;
          const t = setTimeout(() => (gabarits.echec ? reject(new Error("gabarits")) : resolve("gabarits-ia")), gabarits.latenceMs);
          signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); });
        }),
      gabaritsParDefaut: () => "gabarits-defaut",
      construire: (h, g) => ({ html: h, pages: { accueil: h }, avertissements: [g] }),
      secours: () => ({ html: "<html><body>secours</body></html>" }),
    });
    return { promesse, lanceA: () => lanceA, t0 };
  }

  it("vitesse normale : gabarits lancés avant la fin de la page, total ≤ 10 min", async () => {
    const p = fauxModele({ page: PAGE_GROUPE, ...PRINCIPAL });
    const s2 = fauxModele({ page: PAGE_GROUPE, ...SECOURS });
    // Gabarits : 12 000 tokens à 70 tokens/s ≈ 171 s réelles.
    const g = groupe(deuxModeles(p, s2), { latenceMs: s(171) });
    const site = await g.promesse;
    const total = (Date.now() - g.t0) / ECHELLE + 20; // + suite côté navigateur (20 s réelles)
    const lance = g.lanceA() / ECHELLE;
    assert.ok(total <= 600, `${total} s simulées`);
    assert.ok(lance >= 0 && lance < total - 100, `gabarits lancés à ${lance} s`);
    assert.deepEqual(site.avertissements, ["gabarits-ia"]);
    console.log(`    groupe, vitesse normale : ${total.toFixed(0)} s simulées, gabarits lancés à ${lance.toFixed(0)} s, statut ${site.statut}`);
  });

  it("gabarits trop lents ou en échec : gabarits par défaut, délai tenu", async () => {
    for (const gabarits of [{ latenceMs: s(5_000) }, { latenceMs: s(10), echec: true }]) {
      const p = fauxModele({ page: PAGE_GROUPE, ...PRINCIPAL });
      const g = groupe(p.appeler, gabarits);
      const site = await g.promesse;
      assert.ok((Date.now() - g.t0) / ECHELLE <= 560);
      assert.deepEqual(site.avertissements, ["gabarits-defaut"]);
    }
  });

  it("le CSS et le début de la page suffisent pour lancer les gabarits", () => {
    assert.ok(!coquillePrete(PAGE_GROUPE.slice(0, 500)));
    assert.ok(coquillePrete(PAGE_GROUPE.slice(0, 12_000)));
  });
});

// ─── Navigateur : reprise et écritures réessayées ───────────────────────────────────────

describe("navigateur — reprise d'une création interrompue", () => {
  const site = { html: "<html></html>", creation: { statut: "ia" } };

  it("coupure réseau pendant la requête : le site déjà créé est récupéré sans nouvelle génération", async () => {
    let envois = 0;
    const issue = await creerAvecReprise({
      envoyer: async () => { envois++; throw new TypeError("Failed to fetch"); },
      lireEtat: async () => ({ statut: "terminee", inactive: false, resultat: site }),
      delaiMs: 1_000,
      sondageMs: 1,
    });
    assert.equal(envois, 1);
    assert.deepEqual(issue, { type: "reponse", reponse: { ok: true, status: 200, json: site } });
  });

  it("création arrêtée côté serveur : la même demande est renvoyée (reprise de la page partielle)", async () => {
    const reponses = [{ ok: false, status: 202, json: { etat: "en_cours" } }, { ok: true, status: 200, json: site }];
    let envois = 0;
    const issue = await creerAvecReprise({
      envoyer: async () => reponses[envois++],
      lireEtat: async () => ({ statut: "a_reprendre", inactive: false }),
      delaiMs: 1_000,
      sondageMs: 1,
    });
    assert.equal(envois, 2);
    assert.equal(issue.type, "reponse");
  });

  it("aucun résultat dans le délai : état « à reprendre », jamais une erreur", async () => {
    const issue = await creerAvecReprise({
      envoyer: async () => ({ ok: false, status: 202, json: null }),
      lireEtat: async () => ({ statut: "en_cours", inactive: false }),
      delaiMs: 20,
      sondageMs: 2,
    });
    assert.deepEqual(issue, { type: "a_reprendre" });
  });

  it("refus voulu (400, 422) renvoyé tel quel, sans reprise", async () => {
    let envois = 0;
    const issue = await creerAvecReprise({
      envoyer: async () => { envois++; return { ok: false, status: 422, json: { code: "prompt_hors_sujet" } }; },
      lireEtat: async () => null,
      delaiMs: 100,
    });
    assert.equal(envois, 1);
    assert.equal(issue.type === "reponse" && issue.reponse.status, 422);
  });

  it("écriture (enregistrement, rattachement des images) réessayée sur 503 puis réussie", async () => {
    let n = 0;
    const res = await fetchFiable("/api/x", { method: "POST" }, {
      fetcher: (async () => new Response("{}", { status: ++n < 3 ? 503 : 201 })) as typeof fetch,
      attendre: sansAttente,
    });
    assert.equal(res.status, 201);
    assert.equal(n, 3);
  });
});
