/* Page controller: one IPA in, nba2k16.psarc out. The work happens in worker.js. */

import { RosterError, convertRoster } from "./roster.js";

const $ = (id) => document.getElementById(id);
const OUTPUT_NAME = "nba2k16.psarc";

const zone = $("dropIpa");
const input = $("fileIpa");
const clearBtn = $("clearIpa");
const buildBtn = $("buildBtn");
const downloadBtn = $("downloadBtn");

let engineReady = false;
let file = null;
let valid = false;
let building = false;
let requestId = 0; // replies to older requests are ignored
let downloadUrl = null;

function formatBytes(n) {
  if (n < 1e6) return `${(n / 1e3).toFixed(1)} KB`;
  return n < 1e9 ? `${(n / 1e6).toFixed(0)} MB` : `${(n / 1e9).toFixed(2)} GB`;
}

function setEngineState(kind, text) {
  $("engineBadge").className = `pill pill-${kind}`;
  $("engineText").textContent = text;
}

function updateButtons() {
  buildBtn.disabled = !engineReady || !valid || building;
  clearBtn.hidden = !file;
  clearBtn.disabled = building;
}

function showError(message, hint) {
  $("errorBox").textContent = hint ? `${message}\n${hint}` : message;
  $("errorBox").hidden = false;
}

/* Fills the status area; `lines` are plain text, the first one in bold. */
function showStatus(kind, lines, id = "statusIpa") {
  const status = $(id);
  status.replaceChildren();
  if (!lines.length) return;
  const pill = document.createElement("div");
  pill.className = `status-pill status-${kind}`;
  lines.forEach((line, i) => {
    const row = document.createElement(i ? "div" : "strong");
    row.textContent = line;
    pill.append(row);
  });
  status.append(pill);
}

function clearOutput() {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = null;
  for (const id of ["downloadBtn", "resultBox", "errorBox", "progressWrap"]) $(id).hidden = true;
}

function selectFile(next) {
  if (building) return;
  requestId++;
  file = next;
  valid = false;
  input.value = "";
  clearOutput();
  zone.classList.remove("valid", "invalid");
  $("bodyIpa").hidden = Boolean(file);
  showStatus("wait", file ? [`${file.name} (${formatBytes(file.size)})`, "Checking the IPA…"] : []);
  updateButtons();
  if (file) worker.postMessage({ type: "inspect", id: requestId, file });
}

function setProgress(fraction, label) {
  const percent = `${Math.floor(fraction * 100)}%`;
  $("progressBar").style.width = percent;
  $("progressPct").textContent = percent;
  $("progressLabel").textContent = label;
}

async function startBuild() {
  let handle = null;
  if (window.showSaveFilePicker) {
    try {
      handle = await window.showSaveFilePicker({ suggestedName: OUTPUT_NAME });
    } catch (error) {
      if (error.name === "AbortError") return; // the user closed the dialog
      handle = null; // not allowed here: use a normal download
    }
  }
  if (building || !valid) return;
  building = true;
  clearOutput();
  updateButtons();
  $("progressWrap").hidden = false;
  setProgress(0, "Building…");
  worker.postMessage({ type: "build", id: ++requestId, handle });
}

function showResult(report, output) {
  setProgress(1, "Done");
  const box = $("resultBox");
  box.replaceChildren();
  const title = document.createElement("strong");
  title.textContent = output
    ? `✔ ${OUTPUT_NAME} is ready (${formatBytes(report.outputBytes)})`
    : `✔ ${OUTPUT_NAME} was saved (${formatBytes(report.outputBytes)})`;
  const saved = document.createElement("div");
  saved.textContent =
    `Down from ${formatBytes(report.appBytes)}: ${formatBytes(report.savedAssets)} of 64-bit game data and ` +
    `${formatBytes(report.savedExecutable)} of code for newer iPhones removed.`;
  box.append(title, saved);
  box.hidden = false;
  if (output) {
    downloadUrl = URL.createObjectURL(output);
    downloadBtn.hidden = false;
    download();
  }
}

function download() {
  if (downloadUrl) saveAs(downloadUrl, OUTPUT_NAME);
}

function saveAs(url, name) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
}

async function convertRosterFile(source) {
  $("rosterBtn").disabled = true;
  try {
    if (source.size > 64e6) throw new RosterError("This file is too large to be a roster.");
    const { output, players, teams } = await convertRoster(new Uint8Array(await source.arrayBuffer()));
    const url = URL.createObjectURL(new Blob([output]));
    saveAs(url, "roster.iff");
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    showStatus("ok", ["✔ Converted roster.iff downloaded", `${players} players, ${teams} teams`], "rosterStatus");
  } catch (error) {
    const reason = error instanceof RosterError ? error.message : "The roster could not be converted.";
    showStatus("err", [`✖ ${source.name}`, reason], "rosterStatus");
  }
  $("rosterBtn").disabled = false;
}

const worker = new Worker("./worker.js", { type: "module" });

worker.onmessage = ({ data }) => {
  if (data.type === "ready") {
    engineReady = true;
    setEngineState("ready", "Ready");
    updateButtons();
    return;
  }
  if (data.id !== requestId) return;
  if (data.type === "progress") {
    setProgress(data.fraction, "Building…");
  } else if (data.type === "inspected") {
    valid = true;
    zone.classList.add("valid");
    showStatus("ok", [
      `✔ ${file.name} (${formatBytes(file.size)})`,
      "NBA 2K16 v1.06, decrypted",
      `${OUTPUT_NAME} will be ${formatBytes(data.summary.outputBytes)}`,
    ]);
    updateButtons();
  } else if (data.type === "built") {
    building = false;
    updateButtons();
    showResult(data.report, data.output);
  } else if (data.type === "error") {
    if (building) {
      building = false;
      $("progressWrap").hidden = true;
      showError(data.message, data.hint);
    } else {
      zone.classList.add("invalid");
      showStatus("err", [`✖ ${file.name}`, data.message, data.hint].filter(Boolean));
    }
    updateButtons();
  }
};

worker.onerror = (event) => {
  building = false;
  engineReady = false;
  updateButtons();
  setEngineState("error", "Not available");
  showError("The packer could not run in this browser.", event.message || "Use a current Chrome, Edge, Firefox or Safari.");
};

zone.addEventListener("click", (event) => {
  if (!building && event.target !== clearBtn && event.target !== input) input.click();
});
zone.addEventListener("keydown", (event) => {
  if (building || event.target !== zone || (event.key !== "Enter" && event.key !== " ")) return;
  event.preventDefault();
  input.click();
});
input.addEventListener("change", () => input.files[0] && selectFile(input.files[0]));
clearBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  selectFile(null);
});
zone.addEventListener("dragover", (event) => {
  event.preventDefault();
  zone.classList.add("dragover");
});
zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
zone.addEventListener("drop", (event) => {
  event.preventDefault();
  zone.classList.remove("dragover");
  if (event.dataTransfer.files[0]) selectFile(event.dataTransfer.files[0]);
});
buildBtn.addEventListener("click", startBuild);
$("rosterBtn").addEventListener("click", () => $("rosterFile").click());
$("rosterFile").addEventListener("change", (event) => {
  const [source] = event.target.files;
  event.target.value = "";
  if (source) convertRosterFile(source);
});
downloadBtn.addEventListener("click", download);
window.addEventListener("beforeunload", (event) => {
  if (building) event.preventDefault();
});

try {
  new DecompressionStream("deflate-raw");
} catch {
  worker.terminate();
  setEngineState("error", "Browser too old");
  showError("This browser cannot unpack IPA files.", "Use a current Chrome, Edge, Firefox or Safari.");
}
