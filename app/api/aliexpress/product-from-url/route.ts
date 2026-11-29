import { NextRequest, NextResponse } from "next/server";
import { getServerUserPlanOnly } from "@/lib/supabase-server";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { apiError, reponseAbonnementRequis } from "@/lib/api-errors";
import { checkRateLimit } from "@/lib/rate-limit";
import { lireDetailProduit } from "@/lib/aliexpress";
import { importerDepuisLien, type LigneProduit } from "@/lib/import-aliexpress";

const COLONNES = 'id, nom, image, "prixFournisseur", "prixVente", marge, commandes, note, commission, "lienAliExpress", niche';

// Import d'un produit depuis un lien AliExpress (Site Builder, formulaire produit des boutiques),
// réservé aux comptes abonnés. Produit déjà dans le catalogue : lu avec la session de
// l'utilisateur (RLS de produits). Sinon : API Affiliate, puis enregistrement dans produits par
// le service role (la table n'a pas de policy d'écriture). Détail : lib/import-aliexpress.ts.
export async function POST(request: NextRequest) {
  const { supabase, user, plan } = await getServerUserPlanOnly();
  if (!user) {
    return apiError("auth_required", 401, "Connectez-vous pour utiliser le catalogue.");
  }
  if (plan === null) return reponseAbonnementRequis();

  const body = await request.json().catch(() => null);
  const url = body?.url;
  if (!url || typeof url !== "string" || url.length > 2048) {
    return NextResponse.json({ error: "URL manquante", code: "url_missing" }, { status: 400 });
  }

  // Garde-fou du quota de l'API Affiliate (partagé par tous les comptes) : 30 imports par heure
  // et par compte. Un produit déjà en base ne consomme pas d'appel, mais compte aussi.
  if (!(await checkRateLimit(`aliexpress-import:${user.id}`, { max: 30, windowMs: 3_600_000 }))) {
    return apiError("rate_limit", 429, "Trop d'imports en peu de temps. Réessayez dans quelques minutes.");
  }

  const admin = createSupabaseAdminClient();
  const { statut, corps } = await importerDepuisLien(url, {
    lireProduitBase: async (id) => {
      const { data, error } = await supabase.from("produits").select(COLONNES).eq("id", id).maybeSingle();
      if (error) throw error;
      return (data as LigneProduit | null) ?? null;
    },
    lireDetail: (id) => lireDetailProduit(id),
    enregistrer: async (ligne) => {
      // ignoreDuplicates : si un autre compte vient d'importer le même produit, sa ligne est gardée.
      const { error } = await admin.from("produits").upsert(ligne, { onConflict: "id", ignoreDuplicates: true });
      if (error) console.error("[aliexpress/product-from-url] enregistrement du produit :", error.message);
      return !error;
    },
  });

  if (statut >= 500) console.error(`[aliexpress/product-from-url] ${"code" in corps ? corps.code : statut}`);
  return NextResponse.json(corps, { status: statut });
}
