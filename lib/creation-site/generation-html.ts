// Génération fiable du HTML d'un site : plusieurs modèles en chaîne, chacun avec un budget de
// temps ; une page commencée n'est jamais jetée (le modèle suivant la continue) ; validation de
// la sortie et réparation ciblée de la seule partie fautive (fin de document manquante).
//
//   modèle principal (budget B1) ─┬─ page complète ─────────────────────────► site IA
//                                 ├─ coupure / délai / tronqué ─► modèle de secours continue
//                                 └─ erreur non transitoire ────► modèle de secours (début)
//   modèle de secours (budget B2) ─┬─ page complète ───────────────────────► site IA (secours)
//                                  └─ toujours incomplète ─► réparation (fin de document)
//   rien d'exploitable ─► null : l'appelant construit le site de secours (gabarit, sans IA).
//
// L'appel à l'IA est injecté (AppelFlux) : la route branche le SDK Anthropic, les tests un faux
// flux avec des latences, coupures et sorties invalides simulées.

import { estReponseHorsSujet, HorsSujetError } from "@/lib/cadre-createur-site";
import { attendre as attendreReel, delaiBackoff, Echeance, estErreurTransitoire } from "./fiabilite";

export type MessageIa = { role: "user" | "assistant"; content: string | unknown[] };

export type ModeleGeneration = {
  /** principal, secours… : libellé des journaux et de la réponse. */
  nom: string;
  model: string;
  maxTokens: number;
  thinking?: unknown;
  effort?: "high" | "medium" | "low";
  /** Temps maximal accordé à ce modèle, appels de continuation compris. */
  budgetMs: number;
};

export type ResultatAppel = {
  stopReason: string | null;
  /** Contenu complet de la réponse (blocs de réflexion compris), réutilisé tel quel pour une
   *  continuation avec le même modèle : les modèles à réflexion refusent un historique modifié. */
  contenu?: unknown[];
};

/** Un appel en flux. `surTexte` reçoit chaque morceau ; en cas d'erreur ou d'interruption
 *  (signal), le texte déjà reçu est conservé par l'appelant via `surTexte`. */
export type AppelFlux = (p: {
  modele: ModeleGeneration;
  systeme: string;
  messages: MessageIa[];
  signal: AbortSignal;
  surTexte: (morceau: string) => void;
}) => Promise<ResultatAppel>;

export type StatutHtml = "ia" | "secours" | "repare";

export type ResultatHtml = {
  html: string;
  statut: StatutHtml;
  modele: string;
  appels: number;
  essais: { modele: string; issue: string; ms: number }[];
};

export const RELANCE_CONTINUATION =
  "Continue exactement là où tu t'es arrêté dans le code HTML. Reprends immédiatement au caractère suivant sans répéter ce qui précède, sans aucune explication ni balise markdown.";

/** Appels au plus par modèle (premier appel + continuations). */
export const APPELS_MAX_PAR_MODELE = 3;
/** En dessous de ce temps restant, un nouvel appel n'a aucune chance d'aboutir : on s'arrête. */
export const APPEL_MIN_MS = 8_000;

export function nettoyerMarkdown(html: string): string {
  return html.trimStart().startsWith("```")
    ? html.trimStart().replace(/^```(?:html)?\n?/, "").replace(/\n?```\s*$/, "").trim()
    : html.replace(/\n?```\s*$/, "");
}

export function htmlComplet(html: string): boolean {
  return /<\/html>\s*$/i.test(html.trimEnd());
}

/** Réparation ciblée d'une page dont seule la fin manque : retire la balise coupée, ferme un
 *  <style> ouvert, retire un <script> inachevé (du JavaScript coupé casserait la page), puis
 *  ferme </body></html>. null si la page n'a même pas de <body> : rien d'exploitable. */
export function reparerHtml(brut: string): string | null {
  let html = nettoyerMarkdown(brut).replace(/<[^<>]*$/, "");
  if (!/<body\b/i.test(html)) return null;
  const ouverts = (balise: string) =>
    (html.match(new RegExp(`<${balise}\\b`, "gi")) ?? []).length - (html.match(new RegExp(`</${balise}>`, "gi")) ?? []).length;
  if (ouverts("script") > 0) html = html.slice(0, html.toLowerCase().lastIndexOf("<script"));
  if (ouverts("style") > 0) html += "\n</style>";
  if (!/<\/body>/i.test(html)) html += "\n</body>";
  if (!/<\/html>\s*$/i.test(html.trimEnd())) html += "\n</html>";
  return html;
}

/** Longueur minimale d'une page partielle pour qu'elle vaille d'être réparée plutôt que
 *  remplacée par le site de secours. */
export const LONGUEUR_MIN_REPARATION = 4_000;

export async function genererHtmlFiable(p: {
  appeler: AppelFlux;
  systeme: string;
  prompt: string;
  modeles: ModeleGeneration[];
  echeance: Echeance;
  /** Page déjà écrite lors d'une création interrompue : reprise par continuation. */
  prefixe?: string;
  /** Page entière (préfixe compris) à chaque nouveau morceau : progression, sauvegarde partielle. */
  surProgression?: (html: string, modele: string) => void;
  /** Contrôle du budget IA du compte avant chaque appel ; lève une erreur pour refuser. */
  avantAppel?: (modele: ModeleGeneration, texteEnvoye: string) => Promise<void>;
  horloge?: () => number;
  attendre?: (ms: number) => Promise<void>;
  /** Temps minimal pour lancer un appel (défaut APPEL_MIN_MS) et délai de base des tentatives. */
  appelMinMs?: number;
  backoffBaseMs?: number;
  /** Sans premier texte dans ce délai, l'appel est abandonné comme une erreur transitoire. */
  premierTexteMs?: number;
}): Promise<ResultatHtml | null> {
  const horloge = p.horloge ?? Date.now;
  const appelMin = p.appelMinMs ?? APPEL_MIN_MS;
  const backoffBase = p.backoffBaseMs ?? 1_000;
  const pause = p.attendre ?? attendreReel;
  let html = p.prefixe ?? "";
  let appels = 0;
  const essais: ResultatHtml["essais"] = [];
  let dernierModele = p.modeles[0]?.model ?? "";

  for (const [indice, modele] of p.modeles.entries()) {
    if (p.echeance.restantMs() < appelMin) break;
    const finModele = new Echeance(p.echeance.budget(modele.budgetMs), horloge);
    // Contenu exact de la dernière réponse de CE modèle, pour une continuation fidèle.
    let contenuPrecedent: unknown[] | undefined;
    let appelsModele = 0;
    let tentativeTransitoire = 0;

    while (appelsModele < APPELS_MAX_PAR_MODELE && finModele.restantMs() >= appelMin) {
      const messages: MessageIa[] = html
        ? [
            { role: "user", content: p.prompt },
            { role: "assistant", content: contenuPrecedent ?? html },
            { role: "user", content: RELANCE_CONTINUATION },
          ]
        : [{ role: "user", content: p.prompt }];

      try {
        await p.avantAppel?.(modele, p.prompt + html);
      } catch (refus) {
        // Budget IA du compte épuisé : sans page commencée, c'est un refus du plan (renvoyé tel
        // quel) ; avec une page commencée, on la termine par réparation.
        if (!html) throw refus;
        break;
      }

      const t0 = horloge();
      const controleur = new AbortController();
      const minuteur = setTimeout(() => controleur.abort(), finModele.restantMs());
      let recu = "";
      // Veille du premier texte : un appel qui ne renvoie rien est figé, inutile d'attendre.
      let fige = false;
      const veille = p.premierTexteMs
        ? setTimeout(() => {
            if (!recu) {
              fige = true;
              controleur.abort();
            }
          }, p.premierTexteMs)
        : undefined;
      appels += 1;
      appelsModele += 1;
      dernierModele = modele.model;
      try {
        const r = await p.appeler({
          modele,
          systeme: p.systeme,
          messages,
          signal: controleur.signal,
          surTexte: (morceau) => {
            recu += morceau;
            p.surProgression?.(html + recu, modele.model);
          },
        });
        html += recu;
        contenuPrecedent = r.contenu;
        tentativeTransitoire = 0;
        const propre = nettoyerMarkdown(html);
        if (estReponseHorsSujet(propre)) throw new HorsSujetError();
        if (htmlComplet(propre)) {
          essais.push({ modele: modele.model, issue: "complet", ms: horloge() - t0 });
          return { html: propre, statut: indice === 0 && !p.prefixe ? "ia" : "secours", modele: modele.model, appels, essais };
        }
        // Tronqué (plafond de tokens) ou terminé sans </html> : on demande seulement la suite.
        essais.push({ modele: modele.model, issue: r.stopReason === "max_tokens" ? "plafond" : "incomplet", ms: horloge() - t0 });
      } catch (err) {
        if (err instanceof HorsSujetError) throw err;
        html += recu;
        contenuPrecedent = undefined; // réponse interrompue : on continue à partir du texte
        const interrompu = controleur.signal.aborted && !fige;
        essais.push({ modele: modele.model, issue: fige ? "fige" : interrompu ? "delai" : recu ? "coupure" : "erreur", ms: horloge() - t0 });
        if (interrompu) break; // budget du modèle écoulé : le suivant continue la page
        if (!recu) {
          // Rien reçu (erreur ou appel figé) : réessai avec délai croissant si c'est transitoire,
          // sinon repli. Un modèle figé deux fois de suite passe la main au suivant.
          tentativeTransitoire += 1;
          const limite = fige ? 2 : 3;
          if (!(fige || estErreurTransitoire(err)) || tentativeTransitoire >= limite) break;
          const delai = delaiBackoff(tentativeTransitoire, backoffBase, backoffBase * 8);
          if (finModele.restantMs() <= delai + appelMin) break;
          appelsModele -= 1; // un appel sans aucun texte ne compte pas comme une continuation
          await pause(delai);
        }
        // Texte partiel reçu puis coupure : la boucle demande la suite au même modèle.
      } finally {
        clearTimeout(minuteur);
        clearTimeout(veille);
      }
    }
  }

  // Tous les modèles ont épuisé leur budget : réparation de la fin de page si elle est exploitable.
  const repare = html.length >= LONGUEUR_MIN_REPARATION ? reparerHtml(html) : null;
  if (repare && !estReponseHorsSujet(repare)) {
    return { html: repare, statut: "repare", modele: dernierModele, appels, essais };
  }
  return null;
}
