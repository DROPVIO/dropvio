// Prix de vente suggéré d'un produit du catalogue à partir de son prix fournisseur (en EUR) :
// au moins le double du prix fournisseur, arrondi au palier psychologique suivant. Même règle
// pour l'import en masse (scripts/seed-produits.ts) et l'import d'un lien AliExpress
// (lib/import-aliexpress.ts), pour que les produits du catalogue restent comparables.

export const PALIERS_PSYCHOLOGIQUES = [
  9.99, 14.99, 19.99, 24.99, 29.99, 39.99, 49.99, 59.99, 79.99,
  99.99, 129.99, 149.99, 199.99, 249.99, 299.99, 399.99, 499.99,
];

export function prixVenteSuggere(prixFournisseur: number): number {
  const minimum = prixFournisseur * 2;
  const palier = PALIERS_PSYCHOLOGIQUES.find((p) => p >= minimum);
  if (palier !== undefined) return palier;
  return Math.ceil(minimum / 10) * 10 - 0.01;
}

/** Marge brute en % entre prix fournisseur et prix de vente, arrondie (même formule que le seed). */
export function margeSuggeree(prixFournisseur: number, prixVente: number): number {
  return Math.round(((prixVente - prixFournisseur) / prixVente) * 100);
}
