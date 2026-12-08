// Renders one part of bottle/prompts.md, for the host and for the extension in the VM.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

// In the VM the host puts prompts.md in /etc/bottle, and LiquidJS comes from the Pi tree.
const guest = import.meta.url.startsWith("file:///etc/bottle/");
const { Liquid } = createRequire(guest ? "/opt/pi/package.json" : import.meta.url)("liquidjs") as typeof import("liquidjs");
const liquid = new Liquid({ strictVariables: true, strictFilters: true, greedy: false });
const prompts = liquid.parse(readFileSync(new URL(guest ? "../../prompts.md" : "../../../prompts.md", import.meta.url), "utf8"));

export const render = (part: string, values: object = {}): string => {
  const text = String(liquid.renderSync(prompts, { part, ...values })).trim();
  if (!text) throw new Error(`prompts.md has no text for part "${part}"`);
  return text;
};
