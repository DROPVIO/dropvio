// Côté navigateur : envoi d'une création de site avec reprise automatique. La requête de
// génération peut être longue ; si elle est coupée (réseau, délai, mise en veille de l'onglet) ou
// si le serveur répond « en cours » (202), on interroge l'état de la création :
//   - terminée → on récupère le site déjà créé (aucune nouvelle génération, aucun doublon) ;
//   - arrêtée ou inconnue → on renvoie la MÊME demande (même identifiant de suivi), que le
//     serveur reprend à partir de la page partielle ;
//   - toujours active → on attend.
// Au bout du délai sans résultat : « à reprendre », jamais une erreur brute (l'interface propose
// « Reprendre la création », qui relance ce même parcours).
// Dépendances injectées (fetch, horloge, attente) : testé par lib/creation-site/client.test.ts.

export type ReponseCreation = { ok: boolean; status: number; json: Record<string, unknown> | null };

export type EtatDistant = {
  statut: "en_cours" | "terminee" | "a_reprendre" | "inconnu";
  inactive: boolean;
  resultat?: Record<string, unknown>;
};

export type IssueCreation = { type: "reponse"; reponse: ReponseCreation } | { type: "a_reprendre" };

export async function creerAvecReprise(p: {
  envoyer: () => Promise<ReponseCreation>;
  lireEtat: () => Promise<EtatDistant | null>;
  /** Délai total côté navigateur (au-delà : « à reprendre »). */
  delaiMs: number;
  sondageMs?: number;
  /** Nouveaux envois au plus (reprises) après le premier. */
  reprisesMax?: number;
  horloge?: () => number;
  attendre?: (ms: number) => Promise<void>;
}): Promise<IssueCreation> {
  const horloge = p.horloge ?? Date.now;
  const pause = p.attendre ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fin = horloge() + p.delaiMs;
  const sondage = p.sondageMs ?? 3_000;
  let reprises = 0;
  let inconnus = 0;

  const tenter = async (): Promise<IssueCreation | "sonder"> => {
    try {
      const reponse = await p.envoyer();
      if (reponse.status === 202) return "sonder";
      // Réponse définitive (site, ou refus voulu : budget, prompt hors sujet…), ou erreur
      // serveur transitoire (5xx) qui vaut d'interroger l'état puis de reprendre.
      if (reponse.status >= 500) return "sonder";
      return { type: "reponse", reponse };
    } catch {
      return "sonder"; // coupure réseau ou délai : la création continue peut-être côté serveur
    }
  };

  let issue = await tenter();
  while (issue === "sonder") {
    if (horloge() >= fin) return { type: "a_reprendre" };
    await pause(sondage);
    const etat = await p.lireEtat().catch(() => null);
    if (etat?.statut === "terminee" && etat.resultat) {
      return { type: "reponse", reponse: { ok: true, status: 200, json: etat.resultat } };
    }
    const doitReprendre =
      etat?.statut === "a_reprendre" || (etat?.statut === "en_cours" && etat.inactive) || (etat?.statut === "inconnu" && ++inconnus >= 3) || !etat;
    if (doitReprendre && reprises < (p.reprisesMax ?? 3) && horloge() < fin) {
      reprises += 1;
      inconnus = 0;
      issue = await tenter();
    }
  }
  return issue;
}

/** fetch avec nouvelles tentatives bornées (réseau, 429, 5xx) et délai par tentative : pour les
 *  écritures qui suivent la création (enregistrement du site, rattachement des images). */
export async function fetchFiable(
  url: string,
  init: RequestInit,
  options: { tentatives?: number; delaiMs?: number; fetcher?: typeof fetch; attendre?: (ms: number) => Promise<void> } = {}
): Promise<Response> {
  const tentatives = options.tentatives ?? 3;
  const fetcher = options.fetcher ?? fetch;
  const pause = options.attendre ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let derniere: unknown;
  for (let n = 1; n <= tentatives; n++) {
    try {
      const res = await fetcher(url, { ...init, signal: AbortSignal.timeout(options.delaiMs ?? 30_000) });
      if (res.status !== 429 && res.status < 500) return res;
      derniere = res;
      if (n === tentatives) return res;
    } catch (err) {
      derniere = err;
      if (n === tentatives) throw err;
    }
    await pause(Math.min(8_000, 750 * 2 ** (n - 1)));
  }
  throw derniere;
}
