// Mesure réelle de la création de site (appels Anthropic facturés) : même orchestrateur que
// /api/generate-site (lib/creation-site), avec un prompt de démonstration, pour un site seul puis
// un groupe (site boutique). Affiche la durée de chaque étape, le statut (ia, secours, repare,
// gabarit) et vérifie les seuils : site seul ≤ 5 min, groupe ≤ 10 min.
//   set -a; . ./.env.local; set +a; npx tsx scripts/mesurer-creation-site.ts [site|groupe]

import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_GENERATION_SITE } from "../lib/cadre-createur-site";
import { appelFluxAnthropic } from "../lib/creation-site/anthropic";
import { BUDGET_GROUPE, BUDGET_SITE, DELAI_MAX_GROUPE_MS, DELAI_MAX_SITE_MS, MAX_TOKENS_SECOURS, MODELE_SECOURS } from "../lib/creation-site/budgets";
import { creerSiteGroupe, creerSiteSeul } from "../lib/creation-site/orchestrateur";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const appeler = appelFluxAnthropic(client);
const PENSEE = { type: "between_tools" } as unknown;
const MODELES = [
  { nom: "principal", model: "claude-sonnet-5-5", maxTokens: 24_000, thinking: PENSEE, effort: "high" as const },
  { nom: "secours", model: MODELE_SECOURS, maxTokens: MAX_TOKENS_SECOURS, thinking: PENSEE, effort: "medium" as const },
];
const PROMPT_SITE = `Crée une landing page HTML complète, en français, pour vendre « Lampe LED Aurora » (lampe d'ambiance 16 couleurs, télécommande, USB-C, 29,99 €). Sections : hero (emplacement d'image neutre), bénéfices, fonctionnement, caractéristiques, FAQ, appel à l'action, pied de page. CSS complet dans <style>, animations au scroll, responsive. Code COMPLET de <!DOCTYPE html> à </html>. Réponds UNIQUEMENT avec le code HTML.`;
const PROMPT_GROUPE = `Crée la coquille HTML complète d'une boutique en ligne « Maison Lumière » (luminaires d'ambiance) : <nav> avec Accueil et Catalogue, hero, bandeau de confiance, section « Nos produits » vide, pied de page. CSS complet dans <style> avec des variables --site-*. Code COMPLET de <!DOCTYPE html> à </html>. Réponds UNIQUEMENT avec le code HTML.`;

const secours = () => ({ html: "<!DOCTYPE html><html><body>site de secours</body></html>" });

async function site() {
  const t0 = Date.now();
  const r = await creerSiteSeul({ appeler, systeme: SYSTEM_GENERATION_SITE, prompt: PROMPT_SITE, modeles: MODELES, budgets: BUDGET_SITE, libelle: "mesure-site", construire: (h) => ({ html: h }), secours });
  const total = Date.now() - t0;
  console.log(`SITE SEUL : ${(total / 1000).toFixed(1)} s (seuil ${DELAI_MAX_SITE_MS / 1000} s) statut=${r.statut} modele=${r.modele} taille=${r.html.length} étapes=${JSON.stringify(r.mesures)} ${total <= DELAI_MAX_SITE_MS ? "OK" : "DÉPASSÉ"}`);
}

async function groupe() {
  const t0 = Date.now();
  const r = await creerSiteGroupe({
    appeler,
    systeme: SYSTEM_GENERATION_SITE,
    prompt: PROMPT_GROUPE,
    modeles: MODELES,
    budgets: BUDGET_GROUPE,
    libelle: "mesure-groupe",
    // Gabarits mesurés par un second appel en parallèle, comme dans la route.
    genererGabarits: async (coquille, signal) => {
      let texte = "";
      await appeler({ modele: { ...MODELES[0], maxTokens: 12_000, budgetMs: BUDGET_GROUPE.gabaritsMs }, systeme: "", messages: [{ role: "user", content: `Dessine au même design deux blocs HTML (page produit, page d'achat) pour ce site :\n${coquille.slice(0, 20_000)}` }], signal, surTexte: (m) => (texte += m) });
      return texte.length;
    },
    gabaritsParDefaut: () => 0,
    construire: (h, g) => ({ html: h, avertissements: [`gabarits=${g}`] }),
    secours,
  });
  const total = Date.now() - t0;
  console.log(`GROUPE : ${(total / 1000).toFixed(1)} s (seuil ${DELAI_MAX_GROUPE_MS / 1000} s) statut=${r.statut} modele=${r.modele} taille=${r.html.length} ${r.avertissements?.join(" ") ?? ""} étapes=${JSON.stringify(r.mesures)} ${total <= DELAI_MAX_GROUPE_MS ? "OK" : "DÉPASSÉ"}`);
}

const choix = process.argv[2];
(async () => {
  if (!process.env.ANTHROPIC_API_KEY) return console.log("ANTHROPIC_API_KEY absente : mesure réelle impossible.");
  if (!choix || choix === "site") await site();
  if (!choix || choix === "groupe") await groupe();
})();
