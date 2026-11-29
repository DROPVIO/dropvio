// Progression réelle et état de reprise de la création d'un site (table
// progression_generation_site, migrations 071 et 073). Écrite par POST /api/generate-site, lue par
// GET /api/generate-site/progression, interrogée par le Site Builder toutes les 1,5 s.
//
// Migration 073 : statut (en_cours / terminee / a_reprendre), page partielle (html_partiel) et
// réponse finale (resultat). Une création interrompue (coupure réseau, onglet fermé, fonction
// arrêtée) peut ainsi être reprise sans repartir de zéro, et une même demande relancée (même
// identifiant de suivi) renvoie le résultat déjà obtenu au lieu de recréer un site.
//
// Toute écriture est « au mieux » : réessayée (délai croissant) puis abandonnée, sans jamais
// faire échouer la création. Sans la migration 073, seules les colonnes de 071 sont écrites.

import type { SupabaseClient } from "@supabase/supabase-js";
import { avecTentatives } from "@/lib/creation-site/fiabilite";

export const ETAPES_GENERATION = ["preparation", "redaction", "relance", "gabarits", "termine", "erreur"] as const;
export type EtapeGeneration = (typeof ETAPES_GENERATION)[number];

export const STATUTS_CREATION = ["en_cours", "terminee", "a_reprendre"] as const;
export type StatutCreation = (typeof STATUTS_CREATION)[number];

/** Intervalle minimal entre deux écritures du nombre de caractères (au plus 1 par seconde). */
export const INTERVALLE_ECRITURE_MS = 1_000;
/** Intervalle minimal entre deux sauvegardes de la page partielle. */
export const INTERVALLE_PARTIEL_MS = 5_000;
/** Une création « en cours » sans écriture depuis ce délai est considérée comme arrêtée. */
export const CREATION_INACTIVE_MS = 45_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TABLE = "progression_generation_site";

/** Identifiant de suivi envoyé par le client : un uuid, sinon null (pas de suivi). */
export function idSuiviValide(valeur: unknown): string | null {
  return typeof valeur === "string" && UUID.test(valeur) ? valeur.toLowerCase() : null;
}

export function estEtapeGeneration(valeur: unknown): valeur is EtapeGeneration {
  return typeof valeur === "string" && (ETAPES_GENERATION as readonly string[]).includes(valeur);
}

/** Colonne absente (migration 073 non appliquée) : PostgreSQL 42703, PostgREST PGRST204. */
function colonneAbsente(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return e?.code === "42703" || e?.code === "PGRST204" || /column .* does not exist|Could not find the .* column/i.test(e?.message ?? "");
}

type ClientEcriture = Pick<SupabaseClient, "from">;

export type EtatCreation = {
  statut: StatutCreation;
  etape: EtapeGeneration;
  majLe: string;
  htmlPartiel: string | null;
  resultat: unknown;
};

/** État enregistré d'une création (null : inconnue, ou migration 073 absente). */
export async function lireEtatCreation(client: ClientEcriture, userId: string, id: string): Promise<EtatCreation | null> {
  const { data, error } = await client
    .from(TABLE)
    .select("statut, etape, maj_le, html_partiel, resultat")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();
  if (error || !data) return null;
  const ligne = data as { statut: StatutCreation; etape: EtapeGeneration; maj_le: string; html_partiel: string | null; resultat: unknown };
  return { statut: ligne.statut, etape: ligne.etape, majLe: ligne.maj_le, htmlPartiel: ligne.html_partiel, resultat: ligne.resultat };
}

/** Décision au début d'une demande portant un identifiant de suivi déjà connu. */
export function decisionReprise(
  etat: EtatCreation | null,
  maintenant = Date.now()
): { action: "nouvelle" } | { action: "resultat"; resultat: unknown } | { action: "en_cours" } | { action: "reprendre"; prefixe: string } {
  if (!etat) return { action: "nouvelle" };
  if (etat.statut === "terminee" && etat.resultat) return { action: "resultat", resultat: etat.resultat };
  const inactive = maintenant - new Date(etat.majLe).getTime() > CREATION_INACTIVE_MS;
  if (etat.statut === "en_cours" && !inactive) return { action: "en_cours" };
  return etat.htmlPartiel ? { action: "reprendre", prefixe: etat.htmlPartiel } : { action: "nouvelle" };
}

export class SuiviProgressionSite {
  private actif: boolean;
  private etendu = true;
  private derniereEcriture = 0;
  private dernierPartiel = 0;
  private file: Promise<void> = Promise.resolve();
  private etapeCourante: EtapeGeneration = "preparation";
  private statut: StatutCreation = "en_cours";
  private appel = 0;
  private caracteres = 0;
  private partiel: string | null = null;
  private resultat: unknown = null;

  constructor(
    private readonly admin: ClientEcriture,
    private readonly userId: string,
    private readonly id: string | null,
    private readonly maintenant: () => number = Date.now,
    private readonly attendre?: (ms: number) => Promise<void>
  ) {
    this.actif = id !== null;
  }

  /** Démarre le suivi : efface les anciennes lignes du compte (plus d'un jour) puis écrit
   *  l'étape « preparation ». Une reprise garde la page partielle déjà enregistrée. */
  demarrer(prefixe?: string): Promise<void> {
    if (!this.actif) return Promise.resolve();
    if (prefixe) {
      this.partiel = prefixe;
      this.caracteres = prefixe.length;
    }
    const hier = new Date(this.maintenant() - 86_400_000).toISOString();
    this.enchainer(async () => {
      await this.admin.from(TABLE).delete().eq("user_id", this.userId).lt("cree_le", hier);
    });
    return this.ecrire(true);
  }

  etape(etape: EtapeGeneration, appel?: number): Promise<void> {
    this.etapeCourante = etape;
    if (appel !== undefined) this.appel = appel;
    return this.ecrire(true);
  }

  /** Nombre de caractères de HTML reçus : écrit au plus une fois par seconde. La page partielle
   *  (pour la reprise) est jointe au plus toutes les 5 secondes. */
  progres(caracteres: number, htmlPartiel?: string): void {
    this.caracteres = caracteres;
    if (htmlPartiel !== undefined && this.maintenant() - this.dernierPartiel >= INTERVALLE_PARTIEL_MS) {
      this.partiel = htmlPartiel;
      this.dernierPartiel = this.maintenant();
      void this.ecrire(true, true);
      return;
    }
    if (this.maintenant() - this.derniereEcriture >= INTERVALLE_ECRITURE_MS) void this.ecrire(false);
  }

  /** Fin de la création : « terminee » avec la réponse renvoyée au client (relue telle quelle si
   *  la même demande revient), ou « a_reprendre » avec la page partielle. */
  terminer(reussie: boolean, resultat?: unknown): Promise<void> {
    this.statut = reussie ? "terminee" : "a_reprendre";
    if (resultat !== undefined) this.resultat = resultat;
    this.etapeCourante = reussie ? "termine" : "erreur";
    return this.ecrire(true, true);
  }

  /** Identifiant de suivi de la création (null : non suivie). */
  get identifiant(): string | null {
    return this.id;
  }

  /** Attend la fin des écritures en cours (avant de rendre la réponse finale). */
  vider(): Promise<void> {
    return this.file;
  }

  private ecrire(forcer: boolean, avecContenu = false): Promise<void> {
    if (!this.actif || !this.id) return Promise.resolve();
    if (!forcer && this.maintenant() - this.derniereEcriture < INTERVALLE_ECRITURE_MS) return this.file;
    this.derniereEcriture = this.maintenant();
    const base = {
      id: this.id,
      user_id: this.userId,
      etape: this.etapeCourante,
      caracteres: this.caracteres,
      appel: this.appel,
      maj_le: new Date(this.derniereEcriture).toISOString(),
    };
    const etendue = {
      ...base,
      statut: this.statut,
      ...(avecContenu ? { html_partiel: this.partiel, resultat: this.resultat } : {}),
    };
    return this.enchainer(async () => {
      const envoyer = async (ligne: Record<string, unknown>) => {
        const { error } = await this.admin.from(TABLE).upsert(ligne);
        if (error) throw error;
      };
      if (this.etendu) {
        try {
          await avecTentatives(() => envoyer(etendue), { tentatives: 2, delaiBaseMs: 300, attendre: this.attendre, estTransitoire: (e) => !colonneAbsente(e) });
          return;
        } catch (err) {
          if (!colonneAbsente(err)) throw err;
          this.etendu = false; // migration 073 absente : colonnes de 071 seulement
        }
      }
      await avecTentatives(() => envoyer(base), { tentatives: 2, delaiBaseMs: 300, attendre: this.attendre, estTransitoire: () => true });
    });
  }

  /** Écritures en série (l'ordre des étapes est garanti) ; une erreur persistante coupe le suivi. */
  private enchainer(tache: () => Promise<void>): Promise<void> {
    this.file = this.file.then(async () => {
      if (!this.actif) return;
      try {
        await tache();
      } catch (err) {
        this.actif = false;
        console.warn("[progression-site] suivi désactivé :", (err as { message?: string })?.message ?? err);
      }
    });
    return this.file;
  }
}
