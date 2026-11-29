// Extraction de l'ID d'un produit AliExpress depuis un lien collé par l'utilisateur (import du
// Site Builder et des boutiques). Module pur, testé par lib/import-aliexpress.test.ts.
//
// Acceptés :
//   - domaines aliexpress.com et aliexpress.us, avec n'importe quel sous-domaine (fr., www., m.,
//     es., de., …), en http ou https, avec ou sans « https:// » ;
//   - chemins /item/<id>.html, /item/<id>, /i/<id>.html (mobile), /item/<texte>/<id>.html ;
//   - paramètres en trop (?spm=…, #…) ignorés ; ID aussi lu dans ?productId= ou ?itemId=.
// Refusés avec un message dédié : les liens courts (a.aliexpress.com/_…, s.click.aliexpress.com),
// qu'il faudrait suivre jusqu'à AliExpress pour connaître l'ID, et tout autre domaine.

export type ResultatIdAliExpress =
  | { ok: true; id: string }
  | { ok: false; raison: "format" | "domaine" | "lien_court" };

/** Les ID produit AliExpress sont des nombres de 9 à 20 chiffres (ex. 1005006123456789). */
const ID = /^\d{9,20}$/;
const DOMAINES = ["aliexpress.com", "aliexpress.us"];
const HOTES_LIENS_COURTS = ["a.aliexpress.com", "s.click.aliexpress.com", "click.aliexpress.com"];

function domaineAliExpress(hote: string): boolean {
  return DOMAINES.some((d) => hote === d || hote.endsWith(`.${d}`));
}

export function extraireIdAliExpress(saisie: unknown): ResultatIdAliExpress {
  if (typeof saisie !== "string") return { ok: false, raison: "format" };
  const texte = saisie.trim();
  if (!texte || texte.length > 2048) return { ok: false, raison: "format" };

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(texte) ? texte : `https://${texte}`);
  } catch {
    return { ok: false, raison: "format" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, raison: "format" };

  const hote = url.hostname.toLowerCase();
  if (HOTES_LIENS_COURTS.includes(hote)) return { ok: false, raison: "lien_court" };
  if (!domaineAliExpress(hote)) return { ok: false, raison: "domaine" };

  const chemin = url.pathname.match(/\/(?:item|i)\/(?:[^/]+\/)?(\d{9,20})(?:\.html?)?\/?$/i);
  if (chemin) return { ok: true, id: chemin[1] };

  for (const cle of ["productId", "itemId", "product_id"]) {
    const valeur = url.searchParams.get(cle);
    if (valeur && ID.test(valeur)) return { ok: true, id: valeur };
  }
  return { ok: false, raison: "format" };
}

/** Lien canonique d'un produit (enregistré dans produits.lienAliExpress). */
export function lienCanoniqueAliExpress(id: string): string {
  return `https://www.aliexpress.com/item/${id}.html`;
}
