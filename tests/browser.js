/* Runs the page in real browsers with a real IPA and checks the archive's SHA-256:
 *   npx playwright install && node tests/browser.js GAME.ipa [chromium|chromium-picker|firefox|webkit ...] */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as playwright from "playwright";
import { zip } from "./fake_ipa.js";

// The archive tests/compare_with_port.py found identical to the port's tools.
const SHA256 = "b5581d80d4785b46c7cc3dbbfbf6bad5a82733af505a835efd911cba69101fcb";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

const [ipa, ...chosen] = process.argv.slice(2);
if (!ipa) {
  console.error("usage: node tests/browser.js GAME.ipa [chromium|chromium-picker|firefox|webkit ...]");
  process.exit(2);
}

const requests = [];
const server = createServer(async (request, response) => {
  const name = new URL(request.url, "http://x").pathname.replace(/^\/$/, "/index.html").slice(1);
  requests.push(`${request.method} ${name}`);
  if (!["index.html", "style.css", "app.js", "worker.js", "packer.js"].includes(name)) return response.writeHead(404).end();
  response.writeHead(200, { "Content-Type": TYPES[path.extname(name)] }).end(await readFile(path.join(ROOT, name)));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}/`;

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function run(name) {
  const picker = name.endsWith("-picker");
  const work = await mkdtemp(path.join(tmpdir(), "nba2k16-browser-"));
  // A normal profile: private windows limit storage.
  const context = await playwright[name.replace("-picker", "")].launchPersistentContext(work, { acceptDownloads: true });
  try {
    // The save dialog is native, so it is replaced: by a file in private storage, or by nothing.
    await context.addInitScript((usePicker) => {
      window.showSaveFilePicker = usePicker
        ? async ({ suggestedName }) => (await navigator.storage.getDirectory()).getFileHandle(`picked-${suggestedName}`, { create: true })
        : undefined;
    }, picker);
    const page = await context.newPage();
    const problems = [];
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.goto(origin);

    const wrong = path.join(work, "wrong.ipa");
    await writeFile(wrong, zip([["readme.txt", Buffer.from("x")]]));
    await page.setInputFiles("#fileIpa", wrong);
    await page.waitForSelector("#dropIpa.invalid");
    if (!(await page.isDisabled("#buildBtn"))) throw new Error("a wrong file can be built");

    let started = Date.now();
    await page.setInputFiles("#fileIpa", ipa);
    await page.waitForSelector("#dropIpa.valid", { timeout: 60000 });
    const checked = Date.now() - started;

    started = Date.now();
    const download = picker ? null : page.waitForEvent("download", { timeout: 300000 });
    download?.catch(() => {});
    await page.click("#buildBtn");
    await page.waitForSelector("#resultBox:not([hidden]), #errorBox:not([hidden])", { timeout: 300000 });
    if (await page.isVisible("#errorBox")) throw new Error(await page.innerText("#errorBox"));
    const built = Date.now() - started;

    let output = path.join(work, "out.psarc");
    if (picker) {
      // Get the picked file out through a download.
      const saving = page.waitForEvent("download");
      await page.evaluate(async () => {
        const handle = await (await navigator.storage.getDirectory()).getFileHandle("picked-nba2k16.psarc");
        const link = document.createElement("a");
        link.href = URL.createObjectURL(await handle.getFile());
        link.download = "picked.psarc";
        link.click();
      });
      await (await saving).saveAs(output);
    } else {
      const file = await download;
      if (file.suggestedFilename() !== "nba2k16.psarc") throw new Error(`downloaded as ${file.suggestedFilename()}`);
      await file.saveAs(output);
    }
    const digest = await sha256(output);
    if (digest !== SHA256) throw new Error(`wrong archive: ${digest}`);
    if (problems.length) throw new Error(problems.join("\n"));
    console.log(`ok ${name}: checked in ${(checked / 1000).toFixed(1)} s, built in ${(built / 1000).toFixed(1)} s`);
  } finally {
    await context.close();
    await rm(work, { recursive: true, force: true });
  }
}

let failed = false;
for (const name of chosen.length ? chosen : ["chromium", "chromium-picker", "firefox", "webkit"]) {
  try {
    await run(name);
  } catch (error) {
    failed = true;
    console.error(`FAILED ${name}: ${error.message}`);
  }
}
server.close();
const uploads = requests.filter((line) => !line.startsWith("GET "));
if (uploads.length) {
  failed = true;
  console.error(`the page sent data: ${uploads.join(", ")}`);
}
process.exit(failed ? 1 : 0);
