// Branchement de la génération fiable (lib/creation-site/generation-html.ts) sur le SDK Anthropic.
// Le SDK refait déjà jusqu'à 2 tentatives sur 429/5xx/coupure à l'ouverture du flux ; une coupure
// en cours de flux remonte ici et la génération fiable continue la page à partir du texte reçu.

import type Anthropic from "@anthropic-ai/sdk";
import type { AppelFlux, ModeleGeneration } from "./generation-html";

export function appelFluxAnthropic(
  client: Anthropic,
  options: { surUsage?: (model: string, usage: Anthropic.Usage) => void } = {}
): AppelFlux {
  return async ({ modele, systeme, messages, signal, surTexte }) => {
    const parametres = {
      model: modele.model,
      max_tokens: modele.maxTokens,
      ...(modele.effort ? { output_config: { effort: modele.effort } } : {}),
      ...(modele.thinking ? { thinking: modele.thinking as Anthropic.ThinkingConfigParam } : {}),
      // Rôle et périmètre communs aux deux modes, mis en cache (10 % du prix à la relecture).
      system: [{ type: "text" as const, text: systeme, cache_control: { type: "ephemeral" as const } }],
      messages: messages as Anthropic.MessageParam[],
    };
    const flux = client.messages.stream(parametres as Anthropic.MessageStreamParams, { signal });
    flux.on("text", surTexte);
    const message = await flux.finalMessage();
    options.surUsage?.(message.model, message.usage);
    return { stopReason: message.stop_reason, contenu: message.content as unknown[] };
  };
}

export type { ModeleGeneration };
