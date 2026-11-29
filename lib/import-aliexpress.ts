// Import d'un produit depuis un lien AliExpress (Site Builder, formulaire produit des boutiques).
//
// 1. L'ID est extrait du lien (lib/aliexpress-url.ts) ; lien mal formé → 400.
// 2. Produit déjà dans le catalogue Dropvio (table produits, id = ID AliExpress) : réutilisé tel
//    quel, sans appel à l'API (pas de quota consommé, réponse immédiate).
// 3. Sinon, détail lu par l'API Affiliate (aliexpress.affiliate.productdetail.get, en EUR) puis
//    enregistré dans produits, pour être réutilisable par les autres comptes, servir de
//    source_produit_id en boutique et pouvoir être ajouté au catalogue personnel.
// 4. Produit introuvable par l'API, quota atteint ou API en échec : réponse d'erreur claire, la
//    saisie manuelle reste possible.
//
// Logique pure : la base et l'API sont injectées (lib/import-aliexpress.test.ts).

import type { AliExpressProduct, ResultatDetail } from "./aliexpress";
import { extraireIdAliExpress, lienCanoniqueAliExpress } from "./aliexpress-url";
import { margeSuggeree, prixVenteSuggere } from "./prix-suggere";

export type ProduitImporte = {
  /** ID du produit dans le catalogue Dropvio (null s'il n'a pas pu y être enregistré). */
  id: string | null;
  nom: string;
  description: string;
  image: string | null;
  images: string[];
  rating: number | null;
  orders: number | null;
  niche: string | null;
  /** Catégorie AliExpress (premier niveau), à titre indicatif : non convertie en niche Dropvio. */
  categorie: string | null;
  prix_fournisseur: number | null;
  prix_vente: number | null;
  source: "catalogue" | "aliexpress";
};

export type ErreurImport = { error: string; code: string };
export type ReponseImport = { statut: number; corps: ProduitImporte | ErreurImport };

/** Ligne de la table produits (colonnes lues et écrites par l'import). */
export type LigneProduit = {
  id: string;
  nom: string;
  image: string | null;
  prixFournisseur: number | null;
  prixVente: number | null;
  marge: number | null;
  commandes: number | null;
  note: number | null;
  commission: string | null;
  lienAliExpress: string | null;
  niche: string | null;
};

export type DependancesImport = {
  /** Produit du catalogue par son ID ; lève une erreur si la base ne répond pas. */
  lireProduitBase: (id: string) => Promise<LigneProduit | null>;
  lireDetail: (id: string) => Promise<ResultatDetail>;
  /** Enregistre le produit (sans écraser une ligne existante) ; false en cas d'échec. */
  enregistrer: (ligne: LigneProduit) => Promise<boolean>;
};

const ERREURS = {
  lienCourt: {
    statut: 400,
    code: "aliexpress_lien_court",
    error: "Lien court AliExpress non pris en charge : ouvrez-le, puis collez l'adresse complète de la page du produit.",
  },
  urlInvalide: {
    statut: 400,
    code: "aliexpress_url_invalid",
    error: "URL AliExpress invalide. Format attendu : aliexpress.com/item/XXXXXXXXXX.html",
  },
  introuvable: {
    statut: 404,
    code: "aliexpress_introuvable",
    error: "Produit introuvable sur AliExpress (retiré, indisponible ou hors programme d'affiliation). Remplissez les champs à la main.",
  },
  quota: {
    statut: 429,
    code: "aliexpress_quota",
    error: "Le service AliExpress a atteint sa limite d'appels. Réessayez dans quelques minutes ou remplissez les champs à la main.",
  },
  api: {
    statut: 502,
    code: "aliexpress_indisponible",
    error: "Le service AliExpress ne répond pas pour le moment. Réessayez ou remplissez les champs à la main.",
  },
} as const;

function erreur(cle: keyof typeof ERREURS): ReponseImport {
  const { statut, code, error } = ERREURS[cle];
  return { statut, corps: { error, code } };
}

function nombre(valeur: unknown): number | null {
  const n = typeof valeur === "number" ? valeur : parseFloat(String(valeur ?? ""));
  return Number.isFinite(n) ? n : null;
}

function urlImage(valeur: unknown): string | null {
  if (typeof valeur !== "string") return null;
  const brute = valeur.trim().startsWith("//") ? `https:${valeur.trim()}` : valeur.trim();
  try {
    const url = new URL(brute);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Image principale puis galerie, sans doublon, adresses valides seulement. */
export function imagesProduit(p: AliExpressProduct): string[] {
  const galerie = Array.isArray(p.product_small_image_urls) ? p.product_small_image_urls : (p.product_small_image_urls?.string ?? []);
  const toutes = [p.product_main_image_url, ...galerie].map(urlImage).filter((u): u is string => u !== null);
  return [...new Set(toutes)];
}

/** Prix fournisseur en EUR : target_sale_price (converti par l'API) seulement s'il est en EUR. */
function prixFournisseurEur(p: AliExpressProduct): number | null {
  if (p.target_sale_price && (p.target_sale_price_currency ?? "EUR").toUpperCase() === "EUR") {
    const n = nombre(p.target_sale_price);
    if (n !== null && n > 0) return n;
  }
  if (p.sale_price && (p.sale_price_currency ?? "").toUpperCase() === "EUR") {
    const n = nombre(p.sale_price);
    if (n !== null && n > 0) return n;
  }
  return null;
}

/** Ligne produits à partir du détail de l'API (mêmes règles que scripts/seed-produits.ts, sans
 *  valeur inventée : note absente → null). La niche reste vide, la catégorie AliExpress ne
 *  correspondant pas aux niches de Dropvio. */
export function ligneDepuisApi(p: AliExpressProduct, id: string): LigneProduit {
  const prixFournisseur = prixFournisseurEur(p);
  const prixVente = prixFournisseur !== null ? prixVenteSuggere(prixFournisseur) : null;
  const evaluation = nombre(p.evaluate_rate);
  return {
    id,
    nom: p.product_title.trim(),
    image: imagesProduit(p)[0] ?? null,
    prixFournisseur,
    prixVente,
    marge: prixFournisseur !== null && prixVente !== null ? margeSuggeree(prixFournisseur, prixVente) : null,
    commandes: nombre(p.lastest_volume) ?? 0,
    note: evaluation !== null ? Math.round((evaluation / 20) * 10) / 10 : null,
    commission: p.commission_rate ?? null,
    lienAliExpress: urlImage(p.product_detail_url) ?? lienCanoniqueAliExpress(id),
    niche: null,
  };
}

function depuisBase(l: LigneProduit): ProduitImporte {
  return {
    id: l.id,
    nom: l.nom,
    description: l.nom,
    image: l.image ?? null,
    images: l.image ? [l.image] : [],
    rating: l.note ?? null,
    orders: l.commandes ?? null,
    niche: l.niche ?? null,
    categorie: null,
    prix_fournisseur: l.prixFournisseur ?? null,
    prix_vente: l.prixVente ?? null,
    source: "catalogue",
  };
}

export async function importerDepuisLien(url: unknown, deps: DependancesImport): Promise<ReponseImport> {
  const extraction = extraireIdAliExpress(url);
  if (!extraction.ok) return erreur(extraction.raison === "lien_court" ? "lienCourt" : "urlInvalide");
  const { id } = extraction;

  let existant: LigneProduit | null;
  try {
    existant = await deps.lireProduitBase(id);
  } catch {
    existant = null; // Base momentanément indisponible : on tente quand même l'API.
  }
  if (existant) return { statut: 200, corps: depuisBase(existant) };

  const detail = await deps.lireDetail(id);
  if (!detail.ok) {
    if (detail.raison === "introuvable") return erreur("introuvable");
    if (detail.raison === "quota") return erreur("quota");
    return erreur("api");
  }

  const ligne = ligneDepuisApi(detail.produit, id);
  const enregistre = await deps.enregistrer(ligne).catch(() => false);
  return {
    statut: 200,
    corps: {
      // Sans enregistrement, pas d'id : la boutique ne doit pas référencer un produit absent
      // de la table (clé étrangère boutique_produits.source_produit_id).
      id: enregistre ? id : null,
      nom: ligne.nom,
      description: ligne.nom,
      image: ligne.image,
      images: imagesProduit(detail.produit),
      rating: ligne.note,
      orders: ligne.commandes,
      niche: null,
      categorie: detail.produit.first_level_category_name ?? null,
      prix_fournisseur: ligne.prixFournisseur,
      prix_vente: ligne.prixVente,
      source: "aliexpress",
    },
  };
}
