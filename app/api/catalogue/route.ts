import { NextRequest, NextResponse } from "next/server";
import { getServerUserPlanOnly } from "@/lib/supabase-server";
import { dansLePlafond, lireBorneCatalogue } from "@/lib/catalogue-plafond";
import { TABLE_CATALOGUE_UTILISATEUR, migrationCatalogueAbsente, produitIdValide } from "@/lib/catalogue-utilisateur";
import { lirePhotosPrincipales } from "@/lib/catalogue-photos";
import { apiError, reponseAbonnementRequis, erreurServeur } from "@/lib/api-errors";

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

// Échappe les jokers LIKE (% _ \) d'une saisie utilisateur avant de l'envelopper dans %…%.
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// Liste du catalogue (/produits-gagnants/catalogue) : les seuls produits ajoutés par l'utilisateur
// connecté (table catalogue_utilisateur, migration 072). Le lien AliExpress n'est volontairement
// PAS sélectionné : il n'apparaît que sur la fiche (/api/catalogue/[id]). L'image affichée est la
// photo principale choisie par l'utilisateur (catalogue_photos) quand elle existe.
export async function GET(request: NextRequest) {
  const { supabase, user, plan } = await getServerUserPlanOnly();
  if (!user) {
    return apiError("auth_required", 401, "Connectez-vous pour voir le catalogue.");
  }
  if (plan === null) return reponseAbonnementRequis();

  const { searchParams } = new URL(request.url);
  const search = searchParams.get("search")?.trim() ?? "";
  const niche = searchParams.get("niche")?.trim() ?? "";
  const page = Math.max(1, parseInt(searchParams.get("page") ?? "1", 10) || 1);
  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(searchParams.get("limit") ?? String(DEFAULT_LIMIT), 10) || DEFAULT_LIMIT));
  const from = (page - 1) * limit;
  const to = from + limit - 1;

  // Catalogue personnel (migration 072) : seulement les produits que l'utilisateur a ajoutés
  // depuis le finder, le dernier ajouté d'abord. Le produit est joint depuis la table produits
  // (et non la vue produits_dedup) : un produit ajouté reste visible même si un autre relisting
  // AliExpress du même nom devient le représentant de la vue. Recherche et catégorie filtrent
  // sur le produit joint (jointure interne : les lignes sans correspondance sont écartées).
  let query = supabase
    .from(TABLE_CATALOGUE_UTILISATEUR)
    .select("ajoute_le, produits!inner(id, nom, image, prixVente, niche)", { count: "exact" })
    .eq("user_id", user.id)
    .order("ajoute_le", { ascending: false })
    .order("produit_id", { ascending: true })
    .range(from, to);
  if (search) query = query.ilike("produits.nom", `%${escapeLike(search)}%`);
  if (niche) query = query.eq("produits.niche", niche);

  const { data, error, count } = await query;
  if (error) {
    if (migrationCatalogueAbsente(error)) return reponseMigrationCatalogue();
    return erreurServeur("api/catalogue", error);
  }

  type ProduitJoint = { id: string; nom: string; image: string | null; prixVente: number | null; niche: string | null };
  const rows = (data ?? [])
    .map((ligne) => (ligne as unknown as { produits: ProduitJoint | ProduitJoint[] | null }).produits)
    .map((p) => (Array.isArray(p) ? p[0] : p))
    .filter((p): p is ProduitJoint => Boolean(p));
  const total = count ?? 0;
  const ids = rows.map((r) => r.id);

  // Boutiques de l'utilisateur qui contiennent ces produits. Filtre explicite sur SES boutiques :
  // boutique_produits a aussi une policy select_public (boutiques publiques des autres).
  const boutiquesByProduit = new Map<string, { id: string; nom: string }[]>();
  const [{ data: mesBoutiques, error: boutiquesError }, principales] = await Promise.all([
    supabase.from("boutiques").select("id, nom").eq("user_id", user.id),
    lirePhotosPrincipales(supabase, user.id, ids),
  ]);
  if (boutiquesError) {
    return erreurServeur("api/catalogue", boutiquesError);
  }
  const boutiqueNom = new Map((mesBoutiques ?? []).map((b) => [b.id as string, b.nom as string]));
  if (rows.length > 0 && boutiqueNom.size > 0) {
    const { data: copies, error: copiesError } = await supabase
      .from("boutique_produits")
      .select("boutique_id, source_produit_id")
      .in("boutique_id", [...boutiqueNom.keys()])
      .in("source_produit_id", ids);
    if (copiesError) {
      return erreurServeur("api/catalogue", copiesError);
    }
    for (const c of copies ?? []) {
      if (!c.source_produit_id) continue;
      const list = boutiquesByProduit.get(c.source_produit_id) ?? [];
      if (!list.some((b) => b.id === c.boutique_id)) list.push({ id: c.boutique_id, nom: boutiqueNom.get(c.boutique_id) ?? "" });
      boutiquesByProduit.set(c.source_produit_id, list);
    }
  }

  return NextResponse.json({
    products: rows.map((r) => ({
      id: r.id,
      nom: r.nom,
      image: principales.get(r.id as string) ?? r.image ?? null,
      prixVente: r.prixVente ?? null,
      niche: r.niche ?? null,
      boutiques: boutiquesByProduit.get(r.id as string) ?? [],
    })),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    // Liste personnelle : le plafond du plan s'applique à l'ajout (POST), pas à la lecture.
    planLimited: false,
  });
}

function reponseMigrationCatalogue() {
  return apiError("catalogue_migration_requise", 503, "Le catalogue personnel n'est pas encore disponible.");
}

// Ajout d'un produit du finder au catalogue de l'utilisateur (bouton « Ajouter au catalogue »).
// Le produit doit exister et faire partie du catalogue accessible au plan (Pro : 15 000 premiers
// produits, lib/catalogue-plafond.ts). Un produit déjà ajouté n'est pas dupliqué (clé primaire
// user_id + produit_id, insertion ignorée) : la réponse est la même, « ajouté ».
export async function POST(request: NextRequest) {
  const { supabase, user, plan } = await getServerUserPlanOnly();
  if (!user) return apiError("auth_required", 401, "Connectez-vous pour ajouter un produit au catalogue.");
  if (plan === null) return reponseAbonnementRequis();

  const corps = await request.json().catch(() => null);
  const produitId = produitIdValide(corps?.produitId);
  if (!produitId) return apiError("invalid_request", 400, "Requête invalide.");

  const { data: produit, error: erreurProduit } = await supabase
    .from("produits")
    .select("id, commandes")
    .eq("id", produitId)
    .maybeSingle();
  if (erreurProduit) return erreurServeur("api/catalogue POST", erreurProduit);
  if (!produit) return apiError("not_found", 404, "Produit introuvable.");

  let borne;
  try {
    borne = await lireBorneCatalogue(supabase, plan);
  } catch (err) {
    return erreurServeur("api/catalogue POST", err);
  }
  if (!dansLePlafond({ id: produit.id as string, commandes: (produit.commandes as number | null) ?? null }, borne)) {
    return apiError("catalogue_hors_plan", 403, "Ce produit ne fait pas partie du catalogue de votre plan.");
  }

  const { error } = await supabase
    .from(TABLE_CATALOGUE_UTILISATEUR)
    .upsert({ user_id: user.id, produit_id: produitId }, { onConflict: "user_id,produit_id", ignoreDuplicates: true });
  if (error) {
    if (migrationCatalogueAbsente(error)) return reponseMigrationCatalogue();
    return erreurServeur("api/catalogue POST", error);
  }
  return NextResponse.json({ ajoute: true, produitId });
}
