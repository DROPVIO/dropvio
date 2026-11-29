// Catalogue personnel (table catalogue_utilisateur, migration 072) : les produits du catalogue
// global que l'utilisateur a ajoutés depuis le finder (bouton « Ajouter au catalogue »). La page
// Catalogue ne liste que ces produits ; le finder indique ceux qui sont déjà ajoutés.

import type { SupabaseClient } from "@supabase/supabase-js";

export const TABLE_CATALOGUE_UTILISATEUR = "catalogue_utilisateur";

/** Identifiant de produit du catalogue global (id AliExpress : chiffres, parfois lettres). */
export function produitIdValide(valeur: unknown): string | null {
  if (typeof valeur !== "string") return null;
  const id = valeur.trim();
  return id.length > 0 && id.length <= 64 && /^[0-9A-Za-z_-]+$/.test(id) ? id : null;
}

/** Table absente (migration 072 pas encore appliquée) : PostgreSQL 42P01, PostgREST PGRST205. */
export function migrationCatalogueAbsente(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === "42P01" || error.code === "PGRST205" || /catalogue_utilisateur/.test(error.message ?? "");
}

/** Parmi ces produits, ceux que l'utilisateur a déjà ajoutés. Toute erreur (dont la migration
 *  absente) donne un ensemble vide : le finder affiche alors simplement « Ajouter au catalogue ». */
export async function produitsDejaAjoutes(supabase: SupabaseClient, userId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { data, error } = await supabase
    .from(TABLE_CATALOGUE_UTILISATEUR)
    .select("produit_id")
    .eq("user_id", userId)
    .in("produit_id", ids);
  if (error) return new Set();
  return new Set((data ?? []).map((r) => r.produit_id as string));
}
