// Outils de fiabilité de la création de site : reconnaître une erreur transitoire, réessayer
// avec un délai croissant (backoff), respecter une échéance, mesurer chaque étape.
// Module pur (pas d'accès réseau ni base), testé par lib/creation-site/fiabilite.test.ts.

/** Statuts HTTP qui valent la peine d'être réessayés : délai, conflit, quota, surcharge, 5xx. */
const STATUTS_TRANSITOIRES = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

/** Erreur qui peut réussir au prochain essai (réseau, délai, quota, surcharge). Une erreur de
 *  requête (400 : crédit épuisé, paramètre refusé, 401, 403, 404) ne l'est pas : on passe tout de
 *  suite au repli au lieu d'attendre. */
export function estErreurTransitoire(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  if (typeof e.status === "number") return STATUTS_TRANSITOIRES.has(e.status);
  const nom = String(e.name ?? "");
  if (/APIConnection|Timeout|Abort|FetchError/i.test(nom)) return true;
  const code = String(e.code ?? "");
  if (/ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|UND_ERR|EPIPE|ENOTFOUND/i.test(code)) return true;
  if (/network|socket|timed? ?out|overloaded|terminated|fetch failed/i.test(String(e.message ?? ""))) return true;
  return e.cause ? estErreurTransitoire(e.cause) : false;
}

/** Échéance d'une étape ou d'une création entière, avec une horloge injectable (tests). */
export class Echeance {
  private readonly fin: number;
  constructor(
    dureeMs: number,
    private readonly horloge: () => number = Date.now
  ) {
    this.fin = horloge() + dureeMs;
  }
  restantMs(): number {
    return Math.max(0, this.fin - this.horloge());
  }
  depassee(): boolean {
    return this.restantMs() <= 0;
  }
  /** Budget d'une sous-étape : au plus `maxMs`, jamais au-delà de l'échéance, moins une marge. */
  budget(maxMs: number, margeMs = 0): number {
    return Math.max(0, Math.min(maxMs, this.restantMs() - margeMs));
  }
}

export type OptionsTentatives = {
  tentatives?: number;
  delaiBaseMs?: number;
  delaiMaxMs?: number;
  /** Arrête les tentatives quand l'échéance est trop proche pour attendre puis réessayer. */
  echeance?: Echeance;
  estTransitoire?: (err: unknown) => boolean;
  attendre?: (ms: number) => Promise<void>;
  aleatoire?: () => number;
  surNouvelEssai?: (info: { tentative: number; delaiMs: number; erreur: unknown }) => void;
};

export const attendre = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Délai avant la tentative n (1 = premier nouvel essai) : exponentiel, plafonné, avec gigue. */
export function delaiBackoff(n: number, baseMs: number, maxMs: number, aleatoire: () => number = Math.random): number {
  const brut = Math.min(maxMs, baseMs * 2 ** (n - 1));
  return Math.round(brut / 2 + (brut / 2) * aleatoire());
}

/** Exécute `fn` avec des nouvelles tentatives bornées sur les erreurs transitoires. */
export async function avecTentatives<T>(fn: (tentative: number) => Promise<T>, options: OptionsTentatives = {}): Promise<T> {
  const tentatives = options.tentatives ?? 3;
  const estTransitoire = options.estTransitoire ?? estErreurTransitoire;
  const pause = options.attendre ?? attendre;
  let derniere: unknown;
  for (let n = 1; n <= tentatives; n++) {
    try {
      return await fn(n);
    } catch (err) {
      derniere = err;
      if (n === tentatives || !estTransitoire(err)) break;
      const delaiMs = delaiBackoff(n, options.delaiBaseMs ?? 1_000, options.delaiMaxMs ?? 8_000, options.aleatoire);
      if (options.echeance && options.echeance.restantMs() <= delaiMs) break;
      options.surNouvelEssai?.({ tentative: n + 1, delaiMs, erreur: err });
      await pause(delaiMs);
    }
  }
  throw derniere;
}

/** Mesure de durée par étape : journalisée ([creation-site] …) et renvoyée au client. */
export class MesureEtapes {
  private readonly debut: number;
  private readonly durees: Record<string, number> = {};
  constructor(
    private readonly libelle: string,
    private readonly horloge: () => number = Date.now
  ) {
    this.debut = horloge();
  }
  async etape<T>(nom: string, fn: () => Promise<T>): Promise<T> {
    const t0 = this.horloge();
    try {
      return await fn();
    } finally {
      this.noter(nom, this.horloge() - t0);
    }
  }
  noter(nom: string, ms: number) {
    this.durees[nom] = (this.durees[nom] ?? 0) + ms;
  }
  totalMs(): number {
    return this.horloge() - this.debut;
  }
  resume(): Record<string, number> {
    return { ...this.durees, total: this.totalMs() };
  }
  journaliser(extra: Record<string, unknown> = {}) {
    const parties = Object.entries(this.resume()).map(([k, v]) => `${k}=${(v / 1000).toFixed(1)}s`);
    console.log(`[creation-site] ${this.libelle} ${parties.join(" ")} ${JSON.stringify(extra)}`);
  }
}
