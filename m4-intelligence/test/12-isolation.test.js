import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "../src");

test("M4 foundation has no network-capable imports or fetch calls", () => {
  const files = fs.readdirSync(src).filter((f) => f.endsWith(".js"));
  const forbidden = [
    /from\s+["']node:(?:http|https|net|tls|dgram|dns|child_process)["']/,
    /\bfetch\s*\(/,
    /\bWebSocket\b/,
    /\bXMLHttpRequest\b/
  ];
  for (const file of files) {
    const text = fs.readFileSync(path.join(src, file), "utf8");
    for (const re of forbidden) assert.equal(re.test(text), false, `${file} violates isolation rule: ${re}`);
  }
});
