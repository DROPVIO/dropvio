import { NextRequest, NextResponse } from "next/server";
import { getServerUserPlanOnly } from "@/lib/supabase-server";
import { apiError } from "@/lib/api-errors";
import { CREATION_INACTIVE_MS, estEtapeGeneration, idSuiviValide } from "@/lib/progression-site";

// Avancement réel d'une création de site (table progression_generation_site, migrations 071 et
// 073), interrogé par le Site Builder toutes les 1,5 s pendant la génération. Lecture avec la
// session de l'utilisateur : la RLS ne laisse voir que ses propres lignes.
//   - statut : en_cours, terminee ou a_reprendre (073) ; « inactive » : en cours sans écriture
//     depuis CREATION_INACTIVE_MS, la création est à relancer (elle reprend la page partielle) ;
//   - ?resultat=1 : renvoie aussi la réponse finale d'une création terminée (reprise après une
//     coupure réseau ou un rechargement de la page).
// « inconnu » si la ligne n'existe pas encore : l'interface garde sa progression estimée.
export async function GET(request: NextRequest) {
  const { supabase, user } = await getServerUserPlanOnly();
  if (!user) return apiError("auth_required", 401, "Connectez-vous pour suivre la création du site.");

  const params = new URL(request.url).searchParams;
  const id = idSuiviValide(params.get("id"));
  if (!id) return apiError("invalid_request", 400, "Identifiant de suivi invalide.");
  const avecResultat = params.get("resultat") === "1";
  const entetes = { "Cache-Control": "no-store" };

  let ligne: Record<string, unknown> | null = null;
  const etendue = await supabase
    .from("progression_generation_site")
    .select(avecResultat ? "etape, caracteres, appel, maj_le, statut, resultat" : "etape, caracteres, appel, maj_le, statut")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!etendue.error) {
    ligne = etendue.data as Record<string, unknown> | null;
  } else {
    // Migration 073 absente : colonnes de 071 seulement.
    const base = await supabase.from("progression_generation_site").select("etape, caracteres, appel, maj_le").eq("id", id).eq("user_id", user.id).maybeSingle();
    ligne = base.error ? null : (base.data as Record<string, unknown> | null);
  }

  if (!ligne || !estEtapeGeneration(ligne.etape)) {
    return NextResponse.json({ etat: "inconnu" }, { headers: entetes });
  }
  const statut = typeof ligne.statut === "string" ? ligne.statut : null;
  const inactive = statut === "en_cours" && Date.now() - new Date(String(ligne.maj_le)).getTime() > CREATION_INACTIVE_MS;
  return NextResponse.json(
    {
      etat: "connu",
      etape: ligne.etape,
      caracteres: ligne.caracteres,
      appel: ligne.appel,
      majLe: ligne.maj_le,
      statut,
      inactive,
      ...(avecResultat && statut === "terminee" ? { resultat: ligne.resultat } : {}),
    },
    { headers: entetes }
  );
}
