// Mesure réelle de la vitesse de génération des modèles du Site Builder (appel facturé).
//   set -a; . ./.env.local; set +a; npx tsx scripts/mesurer-vitesse-modeles.ts
import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_GENERATION_SITE } from "../lib/cadre-createur-site";
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const prompt = `Crée une landing page HTML complète, en français, pour vendre le produit « Lampe LED Aurora » (lampe d'ambiance 16 couleurs, télécommande, USB-C, prix 29,99 €). Sections : hero avec image (emplacement neutre), bénéfices, fonctionnement, caractéristiques, FAQ, appel à l'action final, pied de page. CSS complet intégré dans <style>, animations au scroll, responsive mobile. Code COMPLET de <!DOCTYPE html> à </html>. Réponds UNIQUEMENT avec le code HTML.`;
async function mesurer(nom: string, params: Record<string, unknown>) {
  const t0 = Date.now(); let premier = 0; let texte = "";
  const stream = client.messages.stream({ system: [{ type: "text", text: SYSTEM_GENERATION_SITE }], messages: [{ role: "user", content: prompt }], ...params } as never);
  stream.on("text", (t: string) => { if (!premier) premier = Date.now() - t0; texte += t; });
  const m = await stream.finalMessage();
  const total = (Date.now() - t0) / 1000;
  console.log(`${nom}: total=${total.toFixed(1)}s premier_token=${(premier/1000).toFixed(1)}s sortie=${m.usage.output_tokens} tok (${(m.usage.output_tokens/((Date.now()-t0-premier)/1000)).toFixed(0)} tok/s) entree=${m.usage.input_tokens} chars=${texte.length} stop=${m.stop_reason} fin_html=${texte.trimEnd().toLowerCase().endsWith("</html>")}`);
}
Promise.allSettled([
  mesurer("sonnet-5-5 high 24k", { model: "claude-sonnet-5-5", max_tokens: 24000, output_config: { effort: "high" }, thinking: { type: "between_tools" } }),
  mesurer("haiku-5-5 16k", { model: "claude-haiku-5-5", max_tokens: 16000 }),
]).then((r) => r.forEach((x) => x.status === "rejected" && console.log("erreur:", (x.reason as Error).message)));
