import { readFileSync } from "node:fs";

/** Tests only: styles.css with every imported file inlined, in cascade order. */
export function readStyles(): string {
  const barrel = new URL("../styles.css", import.meta.url);
  return readFileSync(barrel, "utf8").replace(/@import "(.+?)";/g, (_, path: string) => readFileSync(new URL(path, barrel), "utf8"));
}
