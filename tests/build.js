/* Builds the archive from the command line, with the same code as the page:
 *   node tests/build.js NBA_2K16_v1.06.ipa nba2k16.psarc */
import { openAsBlob } from "node:fs";
import { open } from "node:fs/promises";
import { buildPsarc, inspectIpa } from "../packer.js";

const [ipa, output] = process.argv.slice(2);
if (!output) {
  console.error("usage: node tests/build.js GAME.ipa OUTPUT.psarc");
  process.exit(2);
}
try {
  const blob = await openAsBlob(ipa);
  const plan = await inspectIpa(blob);
  const file = await open(output, "w");
  try {
    const report = await buildPsarc(blob, plan, (bytes) => file.writeFile(bytes));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await file.close();
  }
} catch (error) {
  console.error([error.message, error.hint].filter(Boolean).join("\n"));
  process.exit(1);
}
