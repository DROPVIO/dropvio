import { NextResponse } from "next/server";
import { getServerUserPlanOnly } from "@/lib/supabase-server";
import { apiError, reponseAbonnementRequis, erreurServeur } from "@/lib/api-errors";
import { TABLE_CATALOGUE_UTILISATEUR, migrationCatalogueAbsente } from "@/lib/catalogue-utilisateur";

// Nombre de produits du catalogue du compte connecté (carte du dashboard) : même périmètre que la
// liste /api/catalogue, c'est-à-dire les produits ajoutés depuis le finder (table
// catalogue_utilisateur, migration 072). Lu avec la session de l'utilisateur (RLS : ses lignes).
export async function GET() {
  const { supabase, user, plan } = await getServerUserPlanOnly();
  if (!user) {
    return apiError("auth_required", 401, "Connectez-vous pour voir le catalogue.");
  }
  if (plan === null) return reponseAbonnementRequis();

  const { count, error } = await supabase
    .from(TABLE_CATALOGUE_UTILISATEUR)
    .select("produit_id", { count: "exact", head: true })
    .eq("user_id", user.id);
  if (error) {
    if (migrationCatalogueAbsente(error)) {
      return apiError("catalogue_migration_requise", 503, "Le catalogue personnel n'est pas encore disponible.");
    }
    return erreurServeur("api/catalogue/compte", error);
  }
  return NextResponse.json({ count: count ?? 0 });
}
