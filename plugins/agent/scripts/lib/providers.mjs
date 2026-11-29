import { BUILT_IN_MODELS, listModels } from "../models/registry.mjs";
import { agyProvider } from "../providers/agy/index.mjs";
import { codexProvider } from "../providers/codex/index.mjs";
import { piModelProvider } from "../providers/pi/index.mjs";

// The registry of agent CLI providers. Jobs record the id of the provider that runs them; a
// record without one was written by the Codex-only plugin. The list is the two CLI providers, then
// one provider per registered model. It is built on first use, because the data folder that holds
// the user's model entries is set after this module loads.
const MODEL_PROVIDERS = { pi: piModelProvider };
let providers = null;

function providerMap() {
  if (!providers) {
    providers = new Map([
      [codexProvider.id, codexProvider],
      [agyProvider.id, agyProvider]
    ]);
    for (const entry of listModels()) {
      const make = MODEL_PROVIDERS[entry.harness];
      if (make && !providers.has(entry.id)) {
        providers.set(entry.id, make(entry, { builtIn: BUILT_IN_MODELS.some((model) => model.id === entry.id) }));
      }
    }
  }
  return providers;
}

export const DEFAULT_PROVIDER_ID = codexProvider.id;

export function getProvider(id = DEFAULT_PROVIDER_ID) {
  const map = providerMap();
  const provider = map.get(id);
  if (!provider) {
    throw new Error(`Unknown agent provider "${id}". Known providers: ${[...map.keys()].join(", ")}.`);
  }
  return provider;
}

export function providerForJob(job) {
  return getProvider(job?.provider ?? DEFAULT_PROVIDER_ID);
}

export function listProviders() {
  return [...providerMap().values()];
}

/** Clears the built list, so the next call builds it again from the model registry. */
export function resetProviders() {
  providers = null;
}
