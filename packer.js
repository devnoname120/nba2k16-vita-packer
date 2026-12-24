/* Turns an NBA 2K16 v1.06 IPA into nba2k16.psarc for the PS Vita port.
 *
 * Works on any Blob (a File in the browser, fs.openAsBlob in Node) and streams:
 * the IPA is read by slices and the archive is written front to back, so memory
 * use stays at a few megabytes. No dependencies. */

export const EXPECTED = {
  bundleId: "com.2ksports.nba2k16",
  version: "1.0.64923", // CFBundleShortVersionString of App Store version 1.06
  executable: "NBA 2K16",
  slice: {
    size: 19580224,
    sha256: "1eeb824df2a9eca277862ad05a707224cd30557ae56cff106ee9d43796295e69",
  },
  // Assets.car starts with a 32-bit data package and ends with a 64-bit copy.
  // `size` and `crc32` describe the file cut right after the 32-bit package.
  assets: { fullSize: 3422411894, headerOffset: 0x252e, size: 1650144078, crc32: 0xff832ad3 },
};

export const OUTPUT_NAME = "nba2k16.psarc";

/* An error meant for the user. `hint` says what to do about it. */
export class PackError extends Error {
  constructor(message, hint = "") {
    super(message);
    this.name = "PackError";
    this.hint = hint;
  }
}

const HINT_IPA = "Use the original, decrypted NBA 2K16 v1.06 IPA.";
const utf8 = new TextDecoder();
const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const readRange = async (blob, start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer());

/* ---------- ZIP ---------- */

/* Map of name -> {name, method, encrypted, compressedSize, size, headerOffset}. */
export async function readZipEntries(blob) {
  const notZip = () => new PackError("This file is not a valid IPA (ZIP) file.", "It may be incomplete. " + HINT_IPA);
  const tailStart = Math.max(0, blob.size - 65557);
  const tail = await readRange(blob, tailStart, blob.size);
  const tailView = viewOf(tail);
  let at = tail.length - 22;
  while (at >= 0 && tailView.getUint32(at, true) !== 0x06054b50) at--;
  if (at < 0) throw notZip();
  let count = tailView.getUint16(at + 10, true);
  let size = tailView.getUint32(at + 12, true);
  let offset = tailView.getUint32(at + 16, true);
  if (at >= 20 && tailView.getUint32(at - 20, true) === 0x07064b50) {
    const end64 = Number(tailView.getBigUint64(at - 12, true));
    const record = await readRange(blob, end64, end64 + 56);
    if (record.length < 56 || viewOf(record).getUint32(0, true) !== 0x06064b50) throw notZip();
    count = Number(viewOf(record).getBigUint64(32, true));
    size = Number(viewOf(record).getBigUint64(40, true));
    offset = Number(viewOf(record).getBigUint64(48, true));
  }
  if (offset + size > blob.size) throw notZip();

  const directory = await readRange(blob, offset, offset + size);
  const view = viewOf(directory);
  const entries = new Map();
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > directory.length || view.getUint32(p, true) !== 0x02014b50) throw notZip();
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const next = p + 46 + nameLength + extraLength + view.getUint16(p + 32, true);
    if (next > directory.length) throw notZip();
    const entry = {
      name: utf8.decode(directory.subarray(p + 46, p + 46 + nameLength)),
      encrypted: (view.getUint16(p + 8, true) & 1) !== 0,
      method: view.getUint16(p + 10, true),
      compressedSize: view.getUint32(p + 20, true),
      size: view.getUint32(p + 24, true),
      headerOffset: view.getUint32(p + 42, true),
    };
    // ZIP64 extra field: 64-bit values, only for the fields that overflowed.
    const extraEnd = p + 46 + nameLength + extraLength;
    for (let x = p + 46 + nameLength; x + 4 <= extraEnd; x += 4 + view.getUint16(x + 2, true)) {
      if (view.getUint16(x, true) !== 1) continue;
      let field = x + 4;
      for (const key of ["size", "compressedSize", "headerOffset"]) {
        if (entry[key] !== 0xffffffff || field + 8 > extraEnd) continue;
        entry[key] = Number(view.getBigUint64(field, true));
        field += 8;
      }
    }
    entries.set(entry.name, entry);
    p = next;
  }
  return entries;
}

/* Yields the first `limit` uncompressed bytes of a ZIP entry, in chunks. */
export async function* readEntry(blob, entry, limit = entry.size) {
  const damaged = () => new PackError(`"${entry.name}" is damaged in this IPA.`, "Copy or download the IPA again. " + HINT_IPA);
  const local = await readRange(blob, entry.headerOffset, entry.headerOffset + 30);
  if (local.length < 30 || viewOf(local).getUint32(0, true) !== 0x04034b50) throw damaged();
  if (entry.encrypted || (entry.method !== 0 && entry.method !== 8)) {
    throw new PackError(`"${entry.name}" uses a ZIP feature this page cannot read.`, HINT_IPA);
  }
  const start = entry.headerOffset + 30 + viewOf(local).getUint16(26, true) + viewOf(local).getUint16(28, true);
  let stream = blob.slice(start, start + entry.compressedSize).stream();
  if (entry.method === 8) stream = stream.pipeThrough(new DecompressionStream("deflate-raw"));

  const reader = stream.getReader();
  let left = limit;
  try {
    while (left > 0) {
      let result;
      try {
        result = await reader.read();
      } catch (error) {
        // A broken deflate stream is a TypeError; anything else is a file read problem.
        throw error instanceof TypeError ? damaged() : error;
      }
      if (result.done) throw damaged();
      const chunk = result.value.length > left ? result.value.subarray(0, left) : result.value;
      left -= chunk.length;
      yield chunk;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function readEntryBytes(blob, entry, limit = entry.size) {
  const bytes = new Uint8Array(Math.min(limit, entry.size));
  let at = 0;
  for await (const chunk of readEntry(blob, entry, bytes.length)) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

/* ---------- Info.plist (XML or binary) ---------- */

/* Top-level string values of a property list. */
export function plistStrings(bytes) {
  if (utf8.decode(bytes.subarray(0, 6)) !== "bplist") {
    const out = {};
    const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    for (const [, key, value] of utf8.decode(bytes).matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)) {
      if (!(key in out)) out[key] = value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => entities[name]);
    }
    return out;
  }
  const view = viewOf(bytes);
  const number = (at, width) => {
    let value = 0;
    for (let i = 0; i < width; i++) value = value * 256 + bytes[at + i];
    return value;
  };
  const trailer = bytes.length - 32;
  const offsetWidth = bytes[trailer + 6];
  const refWidth = bytes[trailer + 7];
  const table = number(trailer + 24, 8);
  const locate = (ref) => number(table + ref * offsetWidth, offsetWidth);
  const header = (at) => {
    const count = bytes[at] & 15;
    if (count < 15) return [count, at + 1];
    const width = 1 << (bytes[at + 1] & 15);
    return [number(at + 2, width), at + 2 + width];
  };
  const string = (at) => {
    const [count, start] = header(at);
    if (bytes[at] >> 4 === 5) return utf8.decode(bytes.subarray(start, start + count));
    if (bytes[at] >> 4 !== 6) return null;
    let text = "";
    for (let i = 0; i < count; i++) text += String.fromCharCode(view.getUint16(start + i * 2));
    return text;
  };
  const top = locate(number(trailer + 16, 8));
  const [count, refs] = header(top);
  const out = {};
  for (let i = 0; bytes[top] >> 4 === 13 && i < count; i++) {
    const value = string(locate(number(refs + (count + i) * refWidth, refWidth)));
    if (value !== null) out[string(locate(number(refs + i * refWidth, refWidth)))] = value;
  }
  return out;
}

/* ---------- Mach-O ---------- */

/* {offset, size} of the armv7 slice in a fat or thin executable, or null. */
export function findArmv7Slice(bytes, fileSize = bytes.length) {
  const view = viewOf(bytes);
  if (bytes.length < 28) return null;
  if (view.getUint32(0) === 0xcafebabe) {
    const count = view.getUint32(4);
    for (let i = 0; i < count && 8 + i * 20 + 20 <= bytes.length; i++) {
      const at = 8 + i * 20;
      if (view.getUint32(at) !== 12 || (view.getUint32(at + 4) & 0xffffff) !== 9) continue;
      const slice = { offset: view.getUint32(at + 8), size: view.getUint32(at + 12) };
      return slice.offset + slice.size <= fileSize ? slice : null;
    }
    return null;
  }
  const thin = view.getUint32(0, true) === 0xfeedface && view.getUint32(4, true) === 12 &&
    (view.getUint32(8, true) & 0xffffff) === 9;
  return thin ? { offset: 0, size: fileSize } : null;
}

/* cryptid of a 32-bit Mach-O image: 0 when decrypted or never encrypted. */
export function cryptId(image) {
  const view = viewOf(image);
  let at = 28;
  for (let i = view.getUint32(16, true); i > 0 && at + 20 <= image.length; i--) {
    if (view.getUint32(at, true) === 0x21) return view.getUint32(at + 16, true); // LC_ENCRYPTION_INFO
    const size = view.getUint32(at + 4, true);
    if (size < 8) break;
    at += size;
  }
  return 0;
}

/* ---------- Checksums ---------- */

const CRC_TABLES = (() => {
  const tables = Array.from({ length: 8 }, () => new Int32Array(256));
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    tables[0][i] = c;
  }
  for (let t = 1; t < 8; t++) {
    for (let i = 0; i < 256; i++) tables[t][i] = tables[0][tables[t - 1][i] & 255] ^ (tables[t - 1][i] >>> 8);
  }
  return tables;
})();

/* CRC-32 of `bytes`, continuing from `crc` (slicing-by-8). */
export function crc32(bytes, crc = 0) {
  const [t0, t1, t2, t3, t4, t5, t6, t7] = CRC_TABLES;
  let c = ~crc;
  let i = 0;
  for (const end = bytes.length - 7; i < end; i += 8) {
    c ^= bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
    c = t7[c & 255] ^ t6[(c >>> 8) & 255] ^ t5[(c >>> 16) & 255] ^ t4[c >>> 24] ^
      t3[bytes[i + 4]] ^ t2[bytes[i + 5]] ^ t1[bytes[i + 6]] ^ t0[bytes[i + 7]];
  }
  for (; i < bytes.length; i++) c = t0[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/* MD5 of a short string (PSARC entries carry the MD5 of their path). */
export function md5(text) {
  const message = new TextEncoder().encode(text);
  const padded = new Uint8Array(((message.length + 72) >> 6) << 6);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = viewOf(padded);
  view.setUint32(padded.length - 8, message.length * 8, true);
  const shifts = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let block = 0; block < padded.length; block += 64) {
    let [a, b, c, d] = state;
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      const f = [(b & c) | (~b & d), (d & b) | (~d & c), b ^ c ^ d, c ^ (b | ~d)][round];
      const word = [i, 5 * i + 1, 3 * i + 5, 7 * i][round] & 15;
      const k = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32);
      const sum = (a + f + k + view.getUint32(block + word * 4, true)) | 0;
      const shift = shifts[round * 4 + (i & 3)];
      [a, d, c, b] = [d, c, b, (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0];
    }
    [a, b, c, d].forEach((value, i) => (state[i] = (state[i] + value) | 0));
  }
  const out = new Uint8Array(16);
  state.forEach((value, i) => viewOf(out).setInt32(i * 4, value, true));
  return out;
}

/* ---------- PSARC ---------- */

const PSARC_BLOCK = 0x10000;

/* Everything before the first file's data: header, table of contents, manifest.
 * PSARC 1.4 with 64 KiB stored blocks, the layout tools/pack_psarc.py in
 * mach-o-vita writes by default. `files` is [{name, size}] in archive order. */
export function psarcHead(files) {
  const manifest = new TextEncoder().encode(files.map((file) => file.name).join("\n"));
  const items = [{ name: "", size: manifest.length }, ...files];
  const blockCount = items.reduce((sum, item) => sum + Math.ceil(item.size / PSARC_BLOCK), 0);
  const tocLength = 32 + items.length * 30 + blockCount * 2;
  const head = new Uint8Array(tocLength + manifest.length);
  const view = viewOf(head);
  const setUint40 = (at, value) => {
    view.setUint8(at, Math.floor(value / 2 ** 32));
    view.setUint32(at + 1, value % 2 ** 32);
  };
  head.set(new TextEncoder().encode("PSAR"), 0);
  view.setUint16(4, 1);
  view.setUint16(6, 4);
  head.set(new TextEncoder().encode("zlib"), 8);
  [tocLength, 30, items.length, PSARC_BLOCK, 0].forEach((value, i) => view.setUint32(12 + i * 4, value));
  let block = 0;
  let offset = tocLength;
  items.forEach((item, i) => {
    const at = 32 + i * 30;
    if (item.name) head.set(md5(item.name), at);
    view.setUint32(at + 16, block);
    setUint40(at + 20, item.size);
    setUint40(at + 25, offset);
    for (let left = item.size; left > 0; left -= PSARC_BLOCK, block++) {
      // A full stored block is recorded as 0, a shorter one by its length.
      view.setUint16(32 + items.length * 30 + block * 2, left >= PSARC_BLOCK ? 0 : left);
    }
    offset += item.size;
  });
  head.set(manifest, tocLength);
  return { head, size: offset };
}

/* ---------- NBA 2K16 ---------- */

/* End of the 32-bit data package in Assets.car, from the first signed header.
 * The game's DataAssetDevice scans for this header from the start of the file,
 * takes the first one whose width field is 32, and only ever reads inside it. */
export function assetPackageEnd(head, headerOffset) {
  const signature = "DataAssetDevice V1.0.13 PP&CC Visual Concepts Signed\0";
  const found = utf8.decode(head.subarray(headerOffset, headerOffset + signature.length));
  if (found !== signature || head.length < headerOffset + 88) return -1;
  const view = viewOf(head);
  const payload = Number(view.getBigUint64(headerOffset + 64, true));
  const width = view.getUint32(headerOffset + 72, true);
  const index = view.getUint32(headerOffset + 76, true);
  return width === 32 ? headerOffset + 88 + index + payload : -1;
}

/* Validates the IPA and returns the plan buildPsarc() needs. Throws PackError. */
export async function inspectIpa(blob, expected = EXPECTED) {
  const entries = await readZipEntries(blob);
  const plists = [...entries.keys()].filter((name) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(name));
  if (plists.length !== 1) {
    throw new PackError("This file is not an iOS app: it has no Payload/….app/Info.plist.", HINT_IPA);
  }
  const app = plists[0].slice(0, -"Info.plist".length);
  const infoPlist = await readEntryBytes(blob, entries.get(plists[0]));
  const info = plistStrings(infoPlist);
  if (info.CFBundleIdentifier !== expected.bundleId) {
    const title = info.CFBundleDisplayName || info.CFBundleName || "another app";
    throw new PackError(`This IPA is ${title} (${info.CFBundleIdentifier || "no bundle ID"}), not NBA 2K16.`, HINT_IPA);
  }
  const version = info.CFBundleShortVersionString || info.CFBundleVersion || "unknown";
  if (version !== expected.version) {
    throw new PackError(`This is NBA 2K16 build ${version}. The Vita port needs v1.06 (build ${expected.version}).`, HINT_IPA);
  }

  const executableEntry = entries.get(app + expected.executable);
  const assetsEntry = entries.get(app + "Assets.car");
  if (!executableEntry || !assetsEntry) {
    throw new PackError(`This IPA is incomplete: "${executableEntry ? "Assets.car" : expected.executable}" is missing.`, HINT_IPA);
  }

  const binary = await readEntryBytes(blob, executableEntry);
  const slice = findArmv7Slice(binary);
  if (!slice) throw new PackError("The game executable has no 32-bit ARMv7 code, which the Vita needs.", HINT_IPA);
  const executable = binary.slice(slice.offset, slice.offset + slice.size);
  if (cryptId(executable) !== 0) {
    throw new PackError("The game executable is still encrypted by the App Store.", "You need a decrypted IPA of NBA 2K16 v1.06.");
  }
  if (executable.length !== expected.slice.size || (await sha256(executable)) !== expected.slice.sha256) {
    throw new PackError("The game executable was modified. The Vita port only works with the original one.", HINT_IPA);
  }

  const { assets } = expected;
  const head = await readEntryBytes(blob, assetsEntry, assets.headerOffset + 88);
  if (assetsEntry.size !== assets.fullSize || assetPackageEnd(head, assets.headerOffset) !== assets.size) {
    throw new PackError("Assets.car (the game data) is not the one from NBA 2K16 v1.06.", HINT_IPA);
  }

  // Archive order: sorted by name.
  const files = [
    { name: "Assets.car", size: assets.size, entry: assetsEntry, crc32: assets.crc32 },
    { name: "Info.plist", size: infoPlist.length, bytes: infoPlist },
    { name: expected.executable, size: executable.length, bytes: executable },
  ];
  const { head: psarc, size } = psarcHead(files);
  let appBytes = 0;
  for (const [name, entry] of entries) if (name.startsWith(app)) appBytes += entry.size;
  return {
    files,
    head: psarc,
    size,
    summary: {
      bundleId: info.CFBundleIdentifier,
      version,
      outputBytes: size,
      appBytes,
      savedExecutable: binary.length - executable.length,
      savedAssets: assetsEntry.size - assets.size,
    },
  };
}

/* Writes the archive through `write(bytes)`, strictly in order. `write` must be
 * done with the bytes when its promise resolves: the buffer is reused. */
export async function buildPsarc(blob, plan, write, progress = () => {}) {
  const buffer = new Uint8Array(4 * 1024 * 1024);
  let used = 0;
  let total = 0;
  const flush = async () => {
    if (!used) return;
    await write(buffer.subarray(0, used));
    total += used;
    used = 0;
    progress(total / plan.size);
  };
  const put = async (bytes) => {
    for (let at = 0; at < bytes.length; ) {
      const take = Math.min(bytes.length - at, buffer.length - used);
      buffer.set(bytes.subarray(at, at + take), used);
      used += take;
      at += take;
      if (used === buffer.length) await flush();
    }
  };

  await put(plan.head);
  for (const file of plan.files) {
    if (file.bytes) {
      await put(file.bytes);
      continue;
    }
    let crc = 0;
    for await (const chunk of readEntry(blob, file.entry, file.size)) {
      crc = crc32(chunk, crc);
      await put(chunk);
    }
    if (crc !== file.crc32) {
      throw new PackError(`"${file.name}" does not match NBA 2K16 v1.06: it is damaged or was modified.`, HINT_IPA);
    }
  }
  await flush();
  if (total !== plan.size) throw new Error(`wrote ${total} bytes instead of ${plan.size}`);
  return { name: OUTPUT_NAME, fileCount: plan.files.length, ...plan.summary };
}
