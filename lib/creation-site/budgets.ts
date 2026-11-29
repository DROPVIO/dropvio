// Budgets de temps de la création de site, de bout en bout (vu par l'utilisateur) :
//   - site seul (un produit) : 5 minutes ;
//   - groupe (site boutique : accueil, pages produit et achat, collections, pages légales,
//     plusieurs produits) : 10 minutes.
//
// Le serveur garde une marge pour la suite côté navigateur (insertion des images, enregistrement
// dans « Mes sites ») : 4 min 30 pour un site seul, 9 min pour un groupe. À l'intérieur, chaque
// étape a son budget ; une étape qui le dépasse bascule sur le repli au lieu d'attendre.
//
// Vitesses de référence (sortie en flux, documentation et ordres de grandeur publics, non mesurés
// ici faute de crédit sur le compte API) : modèle principal ≈ 60-80 tokens/s, modèle de secours
// (Haiku) ≈ 150 tokens/s. Une page complète fait 12 000 à 20 000 tokens.

export type BudgetsCreation = {
  /** Temps total accordé au serveur. */
  totalMs: number;
  /** Modèle principal (premier appel et continuations). */
  principalMs: number;
  /** Modèle de secours : continue la page ou la reprend, dans le temps restant. */
  secoursMs: number;
  /** Gabarits produit / achat (groupe), lancés en parallèle de la fin de la page. */
  gabaritsMs: number;
  /** Marge gardée pour l'assemblage et l'enregistrement de l'état. */
  margeMs: number;
  /** En dessous de ce temps restant, un nouvel appel IA n'a aucune chance d'aboutir. */
  appelMinMs: number;
  /** Délai de base entre deux tentatives (doublé à chaque fois, plafonné à 8 fois). */
  backoffBaseMs: number;
  /** Sans premier morceau de texte dans ce délai, l'appel est considéré comme figé : relancé,
   *  puis le modèle suivant prend le relais (au lieu d'attendre tout le budget). */
  premierTexteMs: number;
};

// Site seul : à 70 tokens/s, le modèle principal écrit ~85 % d'une page de 18 000 tokens en
// 210 s ; le secours (plus rapide) termine la fin. Le secours a tout le temps restant : s'il prend
// le relais tôt (modèle principal figé ou en panne), il refait la page entière.
export const BUDGET_SITE: BudgetsCreation = {
  totalMs: 270_000,
  principalMs: 210_000,
  secoursMs: 262_000,
  gabaritsMs: 0,
  margeMs: 8_000,
  appelMinMs: 8_000,
  backoffBaseMs: 1_000,
  premierTexteMs: 30_000,
};

export const BUDGET_GROUPE: BudgetsCreation = {
  totalMs: 540_000,
  principalMs: 420_000,
  secoursMs: 525_000,
  gabaritsMs: 180_000,
  margeMs: 15_000,
  appelMinMs: 8_000,
  backoffBaseMs: 1_000,
  premierTexteMs: 30_000,
};

/** Délais de bout en bout garantis à l'utilisateur. */
export const DELAI_MAX_SITE_MS = 5 * 60_000;
export const DELAI_MAX_GROUPE_MS = 10 * 60_000;

/** Budgets réduits par un facteur (tests de charge : même logique, temps divisé). */
export function budgetsEchelle(b: BudgetsCreation, facteur: number): BudgetsCreation {
  return {
    totalMs: b.totalMs / facteur,
    principalMs: b.principalMs / facteur,
    secoursMs: b.secoursMs / facteur,
    gabaritsMs: b.gabaritsMs / facteur,
    margeMs: b.margeMs / facteur,
    appelMinMs: b.appelMinMs / facteur,
    backoffBaseMs: b.backoffBaseMs / facteur,
    premierTexteMs: b.premierTexteMs / facteur,
  };
}

/** Modèle de secours : plus rapide, sans réflexion, pour finir ou refaire une page dans le délai. */
export const MODELE_SECOURS = "claude-haiku-5-5";
export const MAX_TOKENS_SECOURS = 16_000;
