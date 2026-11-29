// Catalogue personnel (table catalogue_utilisateur, migration 072) : les produits du catalogue
// global que l'utilisateur a ajoutés depuis le finder (bouton « Ajouter au catalogue »). La page
// Catalogue ne liste que ces produits ; le finder indique ceux qui sont déjà ajoutés.

import type { SupabaseClient } from "@supabase/supabase-js";
import { dansLePlafond, type BorneCatalogue } from "./catalogue-plafond";
import type { PlanOuAucun } from "./plan-limits";

export const TABLE_CATALOGUE_UTILISATEUR = "catalogue_utilisateur";

/** Identifiant de produit du catalogue global (id AliExpress : chiffres, parfois lettres). */
export function produitIdValide(valeur: unknown): string | null {
  if (typeof valeur !== "string") return null;
  const id = valeur.trim();
  return id.length > 0 && id.length <= 64 && /^[0-9A-Za-z_-]+$/.test(id) ? id : null;
}

/** Parmi ces produits, ceux que l'utilisateur a déjà ajoutés. Toute erreur donne un ensemble
 *  vide : le finder affiche alors simplement « Ajouter au catalogue ». */
export async function produitsDejaAjoutes(supabase: SupabaseClient, userId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { data, error } = await supabase
    .from(TABLE_CATALOGUE_UTILISATEUR)
    .select("produit_id")
    .eq("user_id", userId)
    .in("produit_id", ids);
  if (error) {
    console.error("[catalogue-utilisateur] lecture des produits ajoutés :", error.message);
    return new Set();
  }
  return new Set((data ?? []).map((r) => r.produit_id as string));
}

export type ResultatAjout = {
  statut: number;
  corps: { ajoute: true; produitId: string } | { error: string; code: string };
};

/** Ajout d'un produit du finder au catalogue de l'utilisateur (POST /api/catalogue). Le produit
 *  doit exister et faire partie du catalogue accessible au plan (Pro : 15 000 premiers produits).
 *  Un produit déjà ajouté n'est pas dupliqué (clé primaire user_id + produit_id, insertion
 *  ignorée) : la réponse est la même, « ajouté ». */
export async function ajouterAuCatalogue(
  supabase: Pick<SupabaseClient, "from">,
  userId: string,
  plan: PlanOuAucun,
  corps: unknown,
  lireBorne: (plan: PlanOuAucun) => Promise<BorneCatalogue | null>
): Promise<ResultatAjout> {
  const produitId = produitIdValide((corps as { produitId?: unknown } | null)?.produitId);
  if (!produitId) return { statut: 400, corps: { error: "Requête invalide.", code: "invalid_request" } };

  const { data: produit, error: erreurProduit } = await supabase
    .from("produits")
    .select("id, commandes")
    .eq("id", produitId)
    .maybeSingle();
  if (erreurProduit) throw erreurProduit;
  if (!produit) return { statut: 404, corps: { error: "Produit introuvable.", code: "not_found" } };

  const borne = await lireBorne(plan);
  if (!dansLePlafond({ id: produit.id as string, commandes: (produit.commandes as number | null) ?? null }, borne)) {
    return { statut: 403, corps: { error: "Ce produit ne fait pas partie du catalogue de votre plan.", code: "catalogue_hors_plan" } };
  }

  const { error } = await supabase
    .from(TABLE_CATALOGUE_UTILISATEUR)
    .upsert({ user_id: userId, produit_id: produitId }, { onConflict: "user_id,produit_id", ignoreDuplicates: true });
  if (error) throw error;
  return { statut: 200, corps: { ajoute: true, produitId } };
}
