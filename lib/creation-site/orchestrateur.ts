// Déroulé d'une création de site, de la génération du HTML au site assemblé, avec un budget de
// temps par étape et un repli à chaque étape. Ne lève jamais d'erreur technique : seul un refus
// voulu remonte (prompt hors sujet, budget IA du compte épuisé avant toute génération).
//
// Site seul : HTML (modèle principal → secours → réparation) → pages ; sinon site de secours.
// Groupe (site boutique) : HTML de l'accueil ; dès que son CSS et le début de la page sont écrits,
// les gabarits produit / achat sont générés EN PARALLÈLE de la fin de la page ; puis assemblage
// des pages ; gabarits en retard ou en échec → gabarits par défaut ; HTML impossible → site de
// secours (gabarit boutique avec les vrais produits).

import { Echeance, MesureEtapes } from "./fiabilite";
import { genererHtmlFiable, type AppelFlux, type ModeleGeneration, type ResultatHtml } from "./generation-html";
import type { BudgetsCreation } from "./budgets";

export type StatutSite = "ia" | "secours" | "repare" | "gabarit";

export type SiteCree<P> = {
  statut: StatutSite;
  /** Page d'accueil (ou page unique). */
  html: string;
  pages?: P;
  avertissements?: string[];
  mesures: Record<string, number>;
  modele: string | null;
};

type Commun = {
  appeler: AppelFlux;
  systeme: string;
  prompt: string;
  /** Modèles dans l'ordre (principal puis secours), budgets non encore appliqués. */
  modeles: Omit<ModeleGeneration, "budgetMs">[];
  budgets: BudgetsCreation;
  prefixe?: string;
  surProgression?: (html: string) => void;
  avantAppel?: (modele: ModeleGeneration, texte: string) => Promise<void>;
  horloge?: () => number;
  attendre?: (ms: number) => Promise<void>;
  libelle: string;
};

function modelesAvecBudgets(c: Commun): ModeleGeneration[] {
  return c.modeles.map((m, i) => ({ ...m, budgetMs: i === 0 ? c.budgets.principalMs : c.budgets.secoursMs }));
}

async function genererHtml(c: Commun, mesure: MesureEtapes, echeance: Echeance, surProgression: (html: string) => void) {
  return mesure.etape("html", () =>
    genererHtmlFiable({
      appeler: c.appeler,
      systeme: c.systeme,
      prompt: c.prompt,
      modeles: modelesAvecBudgets(c),
      echeance,
      prefixe: c.prefixe,
      surProgression,
      avantAppel: c.avantAppel,
      horloge: c.horloge,
      attendre: c.attendre,
      appelMinMs: c.budgets.appelMinMs,
      backoffBaseMs: c.budgets.backoffBaseMs,
      premierTexteMs: c.budgets.premierTexteMs,
    })
  );
}

/** Site d'un produit. `construire` assemble les pages à partir du HTML ; `secours` construit le
 *  site sans IA. Une erreur d'assemblage bascule aussi sur le secours. */
export async function creerSiteSeul<P>(
  c: Commun & {
    construire: (html: string) => { html: string; pages?: P };
    secours: () => { html: string; pages?: P };
  }
): Promise<SiteCree<P>> {
  const mesure = new MesureEtapes(c.libelle, c.horloge);
  const echeance = new Echeance(c.budgets.totalMs - c.budgets.margeMs, c.horloge);
  const html = await genererHtml(c, mesure, echeance, (h) => c.surProgression?.(h));
  return finaliser(c, mesure, html, html ? () => c.construire(html.html) : () => c.secours());
}

/** Site boutique (groupe de pages). */
export async function creerSiteGroupe<P, G>(
  c: Commun & {
    genererGabarits: (coquille: string, signal: AbortSignal) => Promise<G>;
    gabaritsParDefaut: () => G;
    construire: (html: string, gabarits: G) => { html: string; pages?: P; avertissements?: string[] };
    secours: () => { html: string; pages?: P };
  }
): Promise<SiteCree<P>> {
  const horloge = c.horloge ?? Date.now;
  const mesure = new MesureEtapes(c.libelle, c.horloge);
  const echeance = new Echeance(c.budgets.totalMs - c.budgets.margeMs, c.horloge);
  let gabarits: Promise<G> | null = null;
  let controleurGabarits: AbortController | null = null;

  const lancerGabarits = (coquille: string) => {
    if (gabarits || c.budgets.gabaritsMs <= 0) return;
    const controleur = new AbortController();
    controleurGabarits = controleur;
    const minuteur = setTimeout(() => controleur.abort(), echeance.budget(c.budgets.gabaritsMs));
    const t0 = horloge();
    gabarits = c
      .genererGabarits(coquille, controleur.signal)
      .catch(() => c.gabaritsParDefaut())
      .finally(() => {
        clearTimeout(minuteur);
        mesure.noter("gabarits", horloge() - t0);
      });
  };

  const html = await genererHtml(c, mesure, echeance, (h) => {
    c.surProgression?.(h);
    if (!gabarits && coquillePrete(h)) lancerGabarits(h);
  });

  if (!html) {
    (controleurGabarits as AbortController | null)?.abort();
    return finaliser(c, mesure, null, () => c.secours());
  }
  if (!gabarits) lancerGabarits(html.html);
  // Attente des gabarits bornée par l'échéance : en retard → gabarits par défaut.
  const prets = await attendreAuPlus(gabarits ?? Promise.resolve(c.gabaritsParDefaut()), Math.max(0, echeance.restantMs()), c.gabaritsParDefaut);
  return finaliser(c, mesure, html, () => c.construire(html.html, prets));
}

/** Le CSS et le début de la page sont écrits : assez pour que les gabarits reprennent le design. */
export function coquillePrete(html: string): boolean {
  const finStyle = html.search(/<\/style>/i);
  const body = html.search(/<body\b/i);
  return finStyle > 0 && body > finStyle && html.length - body >= 6_000;
}

async function attendreAuPlus<T>(promesse: Promise<T>, ms: number, defaut: () => T): Promise<T> {
  let minuteur: ReturnType<typeof setTimeout> | undefined;
  const delai = new Promise<T>((r) => {
    minuteur = setTimeout(() => r(defaut()), ms);
  });
  try {
    return await Promise.race([promesse, delai]);
  } finally {
    clearTimeout(minuteur);
  }
}

function finaliser<P>(
  c: Commun & { secours: () => { html: string; pages?: P } },
  mesure: MesureEtapes,
  html: ResultatHtml | null,
  construire: () => { html: string; pages?: P; avertissements?: string[] }
): SiteCree<P> {
  let site: { html: string; pages?: P; avertissements?: string[] };
  let statut: StatutSite = html ? html.statut : "gabarit";
  const t0 = (c.horloge ?? Date.now)();
  try {
    site = construire();
  } catch (err) {
    console.error(`[creation-site] ${c.libelle} assemblage impossible, site de secours :`, err instanceof Error ? err.message : err);
    site = c.secours();
    statut = "gabarit";
  }
  mesure.noter("assemblage", (c.horloge ?? Date.now)() - t0);
  const resultat: SiteCree<P> = { ...site, statut, mesures: mesure.resume(), modele: html?.modele ?? null };
  mesure.journaliser({ statut, modele: resultat.modele, appels: html?.appels ?? 0, essais: html?.essais ?? [] });
  return resultat;
}
