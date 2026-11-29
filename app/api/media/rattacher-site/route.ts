import { NextResponse } from "next/server";
import { getServerUserPlanOnly } from "@/lib/supabase-server";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { apiError } from "@/lib/api-errors";

// Taille d'un lot de mise à jour (longueur de l'URL PostgREST), pas une limite d'images.
const LOT_MEDIAS = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Rattache au site enregistré les images générées avec lui (colonne medias.site_id, migration
// 050). Appelée après la sauvegarde du site : les images existent avant que le site ait un id.
// Seuls le site et les images de l'utilisateur connecté sont concernés.
export async function POST(request: Request) {
  const { supabase, user } = await getServerUserPlanOnly();
  if (!user) return apiError("auth_required", 401, "Connectez-vous.");

  const body = await request.json().catch(() => null);
  const siteId = typeof body?.siteId === "string" ? body.siteId : "";
  const mediaIds: unknown[] = Array.isArray(body?.mediaIds) ? body.mediaIds : [];
  // Aucun plafond sur le nombre d'images : la mise à jour est envoyée par lots (taille d'URL).
  if (!UUID.test(siteId) || mediaIds.length === 0 || !mediaIds.every((id) => typeof id === "string" && UUID.test(id))) {
    return apiError("invalid_request", 400, "Requête invalide.");
  }

  const { data: site } = await supabase.from("sites_generes").select("id").eq("id", siteId).eq("user_id", user.id).maybeSingle();
  if (!site) return apiError("not_found", 404, "Site introuvable.");

  // medias n'a pas de policy d'écriture : mise à jour par le service role, limitée à l'utilisateur.
  const admin = createSupabaseAdminClient();
  const ids = [...new Set(mediaIds as string[])];
  let error: { message: string } | null = null;
  for (let i = 0; i < ids.length && !error; i += LOT_MEDIAS) {
    ({ error } = await admin
      .from("medias")
      .update({ site_id: siteId })
      .eq("user_id", user.id)
      .in("id", ids.slice(i, i + LOT_MEDIAS)));
  }
  if (error) {
    console.error("[media/rattacher-site]", error.message);
    return apiError("media_service_indisponible", 503, "Rattachement impossible.");
  }
  return NextResponse.json({ ok: true });
}
