// Exact model strings accepted by `agy --model` (from `agy models`). Antigravity is a
// multi-model gateway, so these span Gemini / Claude / GPT-OSS.
export const MODELS = Object.freeze({
  FLASH_MED: "Gemini 3.5 Flash (Medium)",
  FLASH_HIGH: "Gemini 3.5 Flash (High)",
  FLASH_LOW: "Gemini 3.5 Flash (Low)",
  PRO_LOW: "Gemini 3.1 Pro (Low)",
  PRO_HIGH: "Gemini 3.1 Pro (High)",
  SONNET: "Claude Sonnet 4.6 (Thinking)",
  OPUS: "Claude Opus 4.6 (Thinking)",
  GPT_OSS: "GPT-OSS 120B (Medium)",
});

export const DEFAULT_MODEL = MODELS.FLASH_MED;

export const MODEL_ALIASES = new Map([
  ["flash", MODELS.FLASH_MED],
  ["flash-high", MODELS.FLASH_HIGH],
  ["flash-low", MODELS.FLASH_LOW],
  ["pro", MODELS.PRO_HIGH],
  ["pro-low", MODELS.PRO_LOW],
  ["sonnet", MODELS.SONNET],
  ["opus", MODELS.OPUS],
  ["gpt", MODELS.GPT_OSS],
]);

export function resolveModel(input) {
  if (input == null) return DEFAULT_MODEL;
  const normalized = String(input).trim();
  if (!normalized) return DEFAULT_MODEL;
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

export function suggestAlternatives(failedModelId) {
  const alternatives = [];
  for (const [alias, modelId] of MODEL_ALIASES) {
    if (modelId !== failedModelId) {
      alternatives.push(alias);
    }
  }
  if (alternatives.length === 0) {
    return [...MODEL_ALIASES.keys()];
  }
  return alternatives;
}
