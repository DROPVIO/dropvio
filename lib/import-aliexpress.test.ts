import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { analyserReponseDetail, lireDetailProduit, type AliExpressProduct } from "./aliexpress";
import { extraireIdAliExpress } from "./aliexpress-url";
import { importerDepuisLien, type DependancesImport, type LigneProduit, type ProduitImporte } from "./import-aliexpress";
import { prixVenteSuggere } from "./prix-suggere";

const ID = "1005006123456789";

const ligneBase: LigneProduit = {
  id: ID,
  nom: "Lampe LED Aurora",
  image: "https://ae01.alicdn.com/kf/a.jpg",
  prixFournisseur: 8.5,
  prixVente: 19.99,
  marge: 57,
  commandes: 1200,
  note: 4.7,
  commission: "7%",
  lienAliExpress: `https://www.aliexpress.com/item/${ID}.html`,
  niche: "maison",
};

const produitApi: AliExpressProduct = {
  product_id: Number(ID),
  product_title: " Gourde isotherme 750 ml ",
  product_main_image_url: "https://ae01.alicdn.com/kf/main.jpg",
  product_small_image_urls: { string: ["https://ae01.alicdn.com/kf/main.jpg", "https://ae01.alicdn.com/kf/2.jpg", "pas-une-url"] },
  target_sale_price: "6.20",
  target_sale_price_currency: "EUR",
  evaluate_rate: "96.4%",
  lastest_volume: 340,
  commission_rate: "8.0%",
  product_detail_url: `https://www.aliexpress.com/item/${ID}.html`,
  first_level_category_name: "Home & Garden",
};

/** Dépendances simulées : chaque appel est noté pour vérifier ce qui a été (ou non) appelé. */
function deps(options: { base?: LigneProduit | null; api?: Awaited<ReturnType<DependancesImport["lireDetail"]>>; enregistrement?: boolean }) {
  const appels: string[] = [];
  const enregistrees: LigneProduit[] = [];
  const d: DependancesImport = {
    lireProduitBase: async (id) => {
      appels.push(`base:${id}`);
      return options.base ?? null;
    },
    lireDetail: async (id) => {
      appels.push(`api:${id}`);
      return options.api ?? { ok: false, raison: "introuvable" };
    },
    enregistrer: async (ligne) => {
      appels.push(`enregistrer:${ligne.id}`);
      enregistrees.push(ligne);
      return options.enregistrement ?? true;
    },
  };
  return { d, appels, enregistrees };
}

describe("import AliExpress — produit déjà dans la base Dropvio", () => {
  it("réutilisé tel quel, sans appel à l'API", async () => {
    const { d, appels } = deps({ base: ligneBase });
    const r = await importerDepuisLien(`https://fr.aliexpress.com/item/${ID}.html?spm=a2g0o.home`, d);
    assert.equal(r.statut, 200);
    const corps = r.corps as ProduitImporte;
    assert.equal(corps.source, "catalogue");
    assert.equal(corps.id, ID);
    assert.equal(corps.nom, "Lampe LED Aurora");
    assert.equal(corps.prix_vente, 19.99);
    assert.deepEqual(appels, [`base:${ID}`]);
  });
});

describe("import AliExpress — produit absent de la base, trouvé par l'API (appel simulé)", () => {
  it("rempli depuis l'API puis enregistré dans produits", async () => {
    const { d, appels, enregistrees } = deps({ base: null, api: { ok: true, produit: produitApi } });
    const r = await importerDepuisLien(`m.aliexpress.com/item/${ID}.html`, d);
    assert.equal(r.statut, 200);
    const corps = r.corps as ProduitImporte;
    assert.equal(corps.source, "aliexpress");
    assert.equal(corps.id, ID);
    assert.equal(corps.nom, "Gourde isotherme 750 ml");
    assert.deepEqual(corps.images, ["https://ae01.alicdn.com/kf/main.jpg", "https://ae01.alicdn.com/kf/2.jpg"]);
    assert.equal(corps.prix_fournisseur, 6.2);
    assert.equal(corps.prix_vente, prixVenteSuggere(6.2));
    assert.equal(corps.rating, 4.8);
    assert.equal(corps.orders, 340);
    assert.equal(corps.categorie, "Home & Garden");
    assert.deepEqual(appels, [`base:${ID}`, `api:${ID}`, `enregistrer:${ID}`]);
    assert.equal(enregistrees[0].niche, null); // catégorie AliExpress non convertie en niche
    assert.equal(enregistrees[0].prixVente, prixVenteSuggere(6.2));
  });

  it("enregistrement impossible : import fait quand même, sans id (pas de lien boutique cassé)", async () => {
    const { d } = deps({ base: null, api: { ok: true, produit: produitApi }, enregistrement: false });
    const r = await importerDepuisLien(`https://www.aliexpress.com/item/${ID}.html`, d);
    assert.equal(r.statut, 200);
    assert.equal((r.corps as ProduitImporte).id, null);
  });

  it("prix dans une autre devise : non repris (pas de conversion inventée)", async () => {
    const { d } = deps({ base: null, api: { ok: true, produit: { ...produitApi, target_sale_price: "45", target_sale_price_currency: "CNY" } } });
    const corps = (await importerDepuisLien(`https://www.aliexpress.com/item/${ID}.html`, d)).corps as ProduitImporte;
    assert.equal(corps.prix_fournisseur, null);
    assert.equal(corps.prix_vente, null);
  });
});

describe("import AliExpress — produit introuvable : repli sur la saisie manuelle", () => {
  it("introuvable par l'API → 404, message qui invite à remplir les champs", async () => {
    const { d, appels } = deps({ base: null, api: { ok: false, raison: "introuvable" } });
    const r = await importerDepuisLien(`https://www.aliexpress.com/item/${ID}.html`, d);
    assert.equal(r.statut, 404);
    assert.equal((r.corps as { code: string }).code, "aliexpress_introuvable");
    assert.match((r.corps as { error: string }).error, /Remplissez les champs à la main/);
    assert.ok(!appels.some((a) => a.startsWith("enregistrer")));
  });

  it("quota atteint → 429 ; API en échec ou non configurée → 502", async () => {
    for (const [raison, statut, code] of [
      ["quota", 429, "aliexpress_quota"],
      ["api", 502, "aliexpress_indisponible"],
      ["configuration", 502, "aliexpress_indisponible"],
    ] as const) {
      const { d } = deps({ base: null, api: { ok: false, raison } });
      const r = await importerDepuisLien(`https://www.aliexpress.com/item/${ID}.html`, d);
      assert.equal(r.statut, statut, raison);
      assert.equal((r.corps as { code: string }).code, code, raison);
    }
  });
});

describe("import AliExpress — URL mal formée", () => {
  it("refusée avant toute lecture", async () => {
    for (const url of ["", "pas une url", "https://www.amazon.fr/dp/B0123", "https://www.aliexpress.com/category/100003109/women.html", "https://www.aliexpress.com/item/123.html"]) {
      const { d, appels } = deps({ base: ligneBase });
      const r = await importerDepuisLien(url, d);
      assert.equal(r.statut, 400, url);
      assert.equal((r.corps as { code: string }).code, "aliexpress_url_invalid", url);
      assert.deepEqual(appels, [], url);
    }
  });

  it("lien court : message dédié", async () => {
    const r = await importerDepuisLien("https://a.aliexpress.com/_mKw3xyz", deps({}).d);
    assert.equal((r.corps as { code: string }).code, "aliexpress_lien_court");
  });
});

describe("extraction de l'ID AliExpress", () => {
  it("sous-domaines, mobile, paramètres en trop, sans protocole", () => {
    const urls = [
      `https://fr.aliexpress.com/item/${ID}.html`,
      `https://www.aliexpress.com/item/${ID}.html?spm=a2g0o.productlist&algo_pvid=x#nav`,
      `http://m.aliexpress.com/item/${ID}.html`,
      `https://m.aliexpress.com/i/${ID}.html`,
      `aliexpress.com/item/${ID}`,
      `https://www.aliexpress.us/item/${ID}.html`,
      `https://es.aliexpress.com/item/lampe-led/${ID}.html`,
      `https://www.aliexpress.com/p/detail.html?productId=${ID}`,
      `  https://fr.aliexpress.com/item/${ID}.html  `,
    ];
    for (const url of urls) assert.deepEqual(extraireIdAliExpress(url), { ok: true, id: ID }, url);
  });

  it("autres domaines et chemins sans ID refusés", () => {
    assert.deepEqual(extraireIdAliExpress("https://aliexpress.com.evil.test/item/1005006123456789.html"), { ok: false, raison: "domaine" });
    assert.deepEqual(extraireIdAliExpress("https://www.aliexpress.com/store/1234567"), { ok: false, raison: "format" });
    assert.deepEqual(extraireIdAliExpress(null), { ok: false, raison: "format" });
  });
});

describe("API Affiliate — analyse des réponses", () => {
  it("produit trouvé, produit absent (resp_code 405, liste vide), quota, erreur", () => {
    const reponse = (resp: unknown) => ({ aliexpress_affiliate_productdetail_get_response: { resp_result: resp } });
    assert.equal(analyserReponseDetail(reponse({ resp_code: 200, result: { products: { product: [produitApi] } } })).ok, true);
    assert.deepEqual(analyserReponseDetail(reponse({ resp_code: 405, resp_msg: "Product not exist" })), { ok: false, raison: "introuvable" });
    assert.deepEqual(analyserReponseDetail(reponse({ resp_code: 200, result: { products: { product: [] } } })), { ok: false, raison: "introuvable" });
    assert.deepEqual(analyserReponseDetail({ error_response: { code: "ApiCallLimit", msg: "App call limited" } }), { ok: false, raison: "quota" });
    assert.deepEqual(analyserReponseDetail({ error_response: { code: "IncompleteSignature" } }), { ok: false, raison: "api" });
    assert.deepEqual(analyserReponseDetail("<html>"), { ok: false, raison: "api" });
  });

  it("appel signé, en EUR, avec un fetch simulé (aucun appel réseau)", async () => {
    const avant = { ...process.env };
    process.env.ALIEXPRESS_APP_KEY = "538108";
    process.env.ALIEXPRESS_APP_SECRET = "secret-de-test";
    let appelee = "";
    try {
      const r = await lireDetailProduit(ID, async (url) => {
        appelee = String(url);
        return new Response(JSON.stringify({ aliexpress_affiliate_productdetail_get_response: { resp_result: { resp_code: 200, result: { products: { product: [produitApi] } } } } }));
      });
      assert.equal(r.ok, true);
      const params = new URL(appelee).searchParams;
      assert.equal(params.get("method"), "aliexpress.affiliate.productdetail.get");
      assert.equal(params.get("product_ids"), ID);
      assert.equal(params.get("target_currency"), "EUR");
      assert.match(params.get("sign") ?? "", /^[0-9A-F]{32}$/);
      assert.equal((await lireDetailProduit(ID, async () => { throw new Error("réseau"); })).ok, false);
    } finally {
      process.env = avant;
    }
  });
});

describe("import AliExpress — route", () => {
  it("la route n'affiche plus « introuvable dans notre catalogue » et passe par l'API", () => {
    const route = readFileSync(new URL("../app/api/aliexpress/product-from-url/route.ts", import.meta.url), "utf8");
    assert.ok(route.includes("importerDepuisLien(") && route.includes("lireDetailProduit(id)"));
    assert.doesNotMatch(route, /aliexpress_not_in_catalog|notre catalogue/);
    assert.ok(route.includes('.eq("id", id)'));
  });
});
