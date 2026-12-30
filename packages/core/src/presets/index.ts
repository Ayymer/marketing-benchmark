import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface BundledPresetBrand {
  domain: string;
  name: string;
  aliases?: string[];
  entryUrl?: string;
  hintedOfferPaths?: string[];
}

export interface BundledPresetDefinition {
  id: string;
  label: string;
  description: string;
  country: string;
  brands: BundledPresetBrand[];
}

/**
 * Absolute path to `@perca/core`'s bundled presets directory, resolved via
 * `import.meta.url` (never dependent on `process.cwd()`).
 */
export const PERCA_PRESETS_DIR = fileURLToPath(
  new URL("../../presets", import.meta.url),
);

export function loadBundledPresets(): BundledPresetDefinition[] {
  if (!fs.existsSync(PERCA_PRESETS_DIR)) {
    return [];
  }

  const files = fs
    .readdirSync(PERCA_PRESETS_DIR)
    .filter((file) => file.endsWith(".json"))
    .sort();

  const presets: BundledPresetDefinition[] = [];
  for (const file of files) {
    const raw = fs.readFileSync(path.join(PERCA_PRESETS_DIR, file), "utf8");
    const parsed = JSON.parse(raw) as BundledPresetDefinition;
    if (parsed?.id && Array.isArray(parsed.brands)) {
      presets.push(parsed);
    }
  }
  return presets;
}

export function getBundledPresetById(
  id: string,
): BundledPresetDefinition | undefined {
  return loadBundledPresets().find((preset) => preset.id === id);
}
