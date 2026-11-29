// Site de secours, construit sans IA à partir des gabarits du Site Builder (lib/site-templates.ts,
// les mêmes que l'éditeur de templates) quand aucune génération n'a pu aboutir dans le délai :
// API indisponible, crédit épuisé, sortie inexploitable. L'utilisateur a toujours un site
// complet et modifiable, avec un message et l'action « Relancer la génération IA ».

import {
  buildTemplateHtml,
  buildTemplateHtmlBoutique,
  reassuranceDefaut,
  textesDefaut,
  type ProduitBoutique,
} from "@/lib/site-templates";
import type { SiteCtx } from "@/lib/site-textes";

function premierePhrase(texte: string, max = 140): string {
  const propre = texte.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const phrase = propre.split(/(?<=[.!?])\s/)[0] ?? propre;
  return phrase.length > max ? `${phrase.slice(0, max - 1).trimEnd()}…` : phrase;
}

/** Site d'un produit : nom, description, image, prix réels ; textes par défaut du gabarit pour
 *  le reste (bénéfices, appel à l'action). Aucune note ni avis inventé (le gabarit n'affiche la
 *  preuve sociale que si de vrais chiffres sont fournis). */
export function siteSecoursProduit(p: {
  ctx: SiteCtx;
  nom: string;
  description: string;
  imageUrl?: string | null;
  prixVente?: string | null;
  prixBarre?: string | null;
}): string {
  const defaut = textesDefaut(p.ctx, "generique");
  return buildTemplateHtml({
    ctx: p.ctx,
    categorie: "generique",
    contenu: {
      ...defaut,
      titre: p.nom.trim() || defaut.titre,
      sousTitre: premierePhrase(p.description) || defaut.sousTitre,
      description: p.description.trim() || defaut.description,
    },
    images: { hero: p.imageUrl?.trim() || null, galerie: [null, null, null], avant: null, apres: null },
    prixVente: p.prixVente?.trim() ?? "",
    prixBarre: p.prixBarre?.trim() ?? "",
    reassurance: reassuranceDefaut(p.ctx),
  });
}

/** Site boutique : grille des vrais produits dans le gabarit boutique générique. */
export function siteSecoursBoutique(p: { ctx: SiteCtx; nomBoutique: string; descriptionBoutique: string; produits: ProduitBoutique[] }): string {
  return buildTemplateHtmlBoutique({
    ctx: p.ctx,
    categorie: "generique",
    nomBoutique: p.nomBoutique,
    descriptionBoutique: p.descriptionBoutique,
    produits: p.produits,
    reassurance: reassuranceDefaut(p.ctx),
  });
}
