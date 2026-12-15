// Copies Aurral's lib/automix/ planner into lib/automix/. Usage:
//   node scripts/sync-automix.mjs <aurral-checkout>
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const checkout = process.argv[2];
if (!checkout) {
  console.error("Usage: node scripts/sync-automix.mjs <aurral-checkout>");
  process.exit(1);
}

const source = join(resolve(checkout), "lib", "automix");
const target = join(import.meta.dirname, "..", "lib", "automix");
const commit = execFileSync(
  "git",
  ["-C", resolve(checkout), "rev-parse", "HEAD"],
  {
    encoding: "utf8",
  },
).trim();

mkdirSync(target, { recursive: true });
const files = readdirSync(source).filter((name) => name.endsWith(".ts"));
for (const name of files) copyFileSync(join(source, name), join(target, name));
writeFileSync(join(target, "SOURCE"), `${commit}\n`);
console.log(`Synced ${files.length} files from Aurral ${commit.slice(0, 12)}.`);
