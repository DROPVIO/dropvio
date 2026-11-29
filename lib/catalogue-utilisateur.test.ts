import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { migrationCatalogueAbsente, produitIdValide, produitsDejaAjoutes } from "./catalogue-utilisateur";

const lire = (chemin: string) => readFileSync(new URL(`../${chemin}`, import.meta.url), "utf8");

describe("catalogue personnel — règles", () => {
  it("identifiant de produit validé", () => {
    assert.equal(produitIdValide(" 1005006123456789 "), "1005006123456789");
    for (const v of [null, 42, "", "a b", "x".repeat(65), "1;drop"]) assert.equal(produitIdValide(v), null, String(v));
  });

  it("migration 072 absente reconnue (PostgreSQL et PostgREST)", () => {
    assert.ok(migrationCatalogueAbsente({ code: "42P01" }));
    assert.ok(migrationCatalogueAbsente({ code: "PGRST205", message: "Could not find the table 'public.catalogue_utilisateur'" }));
    assert.ok(!migrationCatalogueAbsente({ code: "23505" }));
    assert.ok(!migrationCatalogueAbsente(null));
  });

  it("produits déjà ajoutés : filtrés sur l'utilisateur, ensemble vide en cas d'erreur", async () => {
    const appels: string[] = [];
    const faux = (resultat: { data: unknown; error: unknown }) =>
      ({
        from: (table: string) => ({
          select: () => ({
            eq: (col: string, val: string) => {
              appels.push(`${table}.${col}=${val}`);
              return { in: async () => resultat };
            },
          }),
        }),
      }) as unknown as Parameters<typeof produitsDejaAjoutes>[0];
    const ok = await produitsDejaAjoutes(faux({ data: [{ produit_id: "1" }], error: null }), "u1", ["1", "2"]);
    assert.deepEqual([...ok], ["1"]);
    assert.deepEqual(appels, ["catalogue_utilisateur.user_id=u1"]);
    assert.equal((await produitsDejaAjoutes(faux({ data: null, error: { code: "42P01" } }), "u1", ["1"])).size, 0);
  });
});

describe("catalogue personnel — routes et interface", () => {
  it("la liste ne lit plus la vue globale, seulement les produits ajoutés par l'utilisateur", () => {
    const route = lire("app/api/catalogue/route.ts");
    const get = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function POST"));
    assert.doesNotMatch(get, /from\("produits_dedup"\)/);
    assert.ok(get.includes(".from(TABLE_CATALOGUE_UTILISATEUR)") && get.includes('.eq("user_id", user.id)'));
    const compte = lire("app/api/catalogue/compte/route.ts");
    assert.doesNotMatch(compte, /from\("produits_dedup"\)/);
    assert.ok(compte.includes('.eq("user_id", user.id)'));
  });

  it("ajout : produit vérifié, plafond du plan appliqué, doublon ignoré", () => {
    const route = lire("app/api/catalogue/route.ts");
    const post = route.slice(route.indexOf("export async function POST"));
    assert.ok(post.includes("produitIdValide(") && post.includes("dansLePlafond("));
    assert.ok(post.includes('onConflict: "user_id,produit_id", ignoreDuplicates: true'));
  });

  it("finder : bouton « Ajouter au catalogue » → « Ajouté », état renvoyé par la route", () => {
    const page = lire("app/produits-gagnants/page.tsx");
    assert.ok(page.includes('t("cardAddCatalogue")') && page.includes('t("cardAddedCatalogue")'));
    assert.ok(page.includes('fetch("/api/catalogue", {') && page.includes("disabled={ajouteAuCatalogue}"));
    assert.ok(lire("app/api/aliexpress/products/route.ts").includes("dansCatalogue: ajoutes.has(p.id)"));
    for (const langue of ["fr", "en", "es", "it"]) {
      const m = JSON.parse(lire(`messages/${langue}.json`));
      assert.ok(m.dashboard.produits.cardAddCatalogue && m.dashboard.produits.cardAddedCatalogue, langue);
      assert.ok(m.apiErrors.catalogue_migration_requise && m.apiErrors.catalogue_hors_plan, langue);
    }
  });

  it("finder : plus de filtre de commandes, les autres filtres restent", () => {
    const page = lire("app/produits-gagnants/page.tsx");
    assert.doesNotMatch(page, /commandesMin|ordersMinLabel/);
    for (const filtre of ['params.set("niche"', 'params.set("priceMax"', 'params.set("noteMin"', 'params.set("margeMin"']) {
      assert.ok(page.includes(filtre), filtre);
    }
  });

  it("migration 072 : clé primaire anti-doublon et RLS sur ses propres lignes", () => {
    const sql = lire("supabase/migrations/072_catalogue_utilisateur.sql");
    assert.ok(sql.includes("primary key (user_id, produit_id)"));
    assert.ok(sql.includes("enable row level security"));
    assert.equal(sql.match(/\(select auth\.uid\(\)\) = user_id/g)?.length, 3);
  });
});

describe("photos d'un site : plus de limite à 3", () => {
  it("client et serveur sans plafond", () => {
    assert.doesNotMatch(lire("components/site-builder/ChoixPhotosSite.tsx"), /NOMBRE_PHOTOS_SITE_MAX|t\("max"/);
    const route = lire("app/api/media/rattacher-site/route.ts");
    assert.doesNotMatch(route, /mediaIds\.length > /);
    assert.ok(route.includes("LOT_MEDIAS"));
  });
});
