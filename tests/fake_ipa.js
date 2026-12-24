/* Builds small IPAs with made-up contents, and the `expected` values to match. */
import { createHash } from "node:crypto";
import { crc32, deflateRawSync } from "node:zlib";

const SIGNATURE = "DataAssetDevice V1.0.13 PP&CC Visual Concepts Signed\0";
const HEADER_OFFSET = 0x252e;

/* Deterministic bytes that do not compress to nothing. */
export function noise(length, seed) {
  const out = Buffer.alloc(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = (x >>> 16) & 0x3f;
  }
  return out;
}

export function machO({ subtype = 9, cryptid = 0, size = 90000, seed = 1 } = {}) {
  const out = noise(size, seed);
  out.fill(0, 0, 28 + 20);
  [0xfeedface, 12, subtype, 2, 1, 20, 0].forEach((v, i) => out.writeUInt32LE(v, i * 4));
  [0x21, 20, 0x1000, 0x1000, cryptid].forEach((v, i) => out.writeUInt32LE(v, 28 + i * 4));
  return out;
}

export function fat(slices) {
  const parts = [Buffer.alloc(0x1000)];
  parts[0].writeUInt32BE(0xcafebabe, 0);
  parts[0].writeUInt32BE(slices.length, 4);
  let offset = 0x1000;
  slices.forEach(({ type, subtype, data }, i) => {
    [type, subtype, offset, data.length, 12].forEach((v, j) => parts[0].writeUInt32BE(v, 8 + i * 20 + j * 4));
    parts.push(data);
    offset += data.length;
  });
  return Buffer.concat(parts);
}

function assetPackage(width, payload) {
  const index = noise(100, width);
  const header = Buffer.alloc(88);
  header.write(SIGNATURE, "latin1");
  header.writeBigUInt64LE(BigInt(payload.length), 64);
  header.writeUInt32LE(width, 72);
  header.writeUInt32LE(index.length, 76);
  return Buffer.concat([header, index, payload]);
}

export function plistXml(values) {
  const rows = Object.entries(values).map(([k, v]) => `<key>${k}</key>\n<string>${v}</string>`);
  return Buffer.from(`<?xml version="1.0"?><plist version="1.0"><dict>${rows.join("\n")}</dict></plist>`);
}

/* files: [name, data, {store, encrypted}]; zip64 moves every size and offset to ZIP64 fields. */
export function zip(files, { zip64 = false } = {}) {
  const parts = [];
  const directory = [];
  let offset = 0;
  const push = (...buffers) => buffers.forEach((b) => { parts.push(b); offset += b.length; });
  for (const [name, data, options = {}] of files) {
    const packed = options.store ? data : deflateRawSync(data);
    const method = options.store ? 0 : 8;
    const flags = options.encrypted ? 1 : 0;
    const nameBytes = Buffer.from(name);
    const at = offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(7, 28); // an extra field only the local header has
    push(local, nameBytes, Buffer.alloc(7), packed);
    const extra = zip64 ? Buffer.alloc(28) : Buffer.alloc(0);
    if (zip64) {
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(24, 2);
      [data.length, packed.length, at].forEach((v, i) => extra.writeBigUInt64LE(BigInt(v), 4 + i * 8));
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(zip64 ? 0xffffffff : packed.length, 20);
    central.writeUInt32LE(zip64 ? 0xffffffff : data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(zip64 ? 0xffffffff : at, 42);
    directory.push(central, nameBytes, extra);
  }
  const start = offset;
  push(...directory);
  const size = offset - start;
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(BigInt(files.length), 32);
    record.writeBigUInt64LE(BigInt(size), 40);
    record.writeBigUInt64LE(BigInt(start), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset), 8);
    push(record, locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(zip64 ? 0xffff : files.length, 10);
  end.writeUInt32LE(zip64 ? 0xffffffff : size, 12);
  end.writeUInt32LE(zip64 ? 0xffffffff : start, 16);
  push(end);
  return Buffer.concat(parts);
}

/* A complete fake game: its parts, its files for zip(), and the matching `expected`. */
export function fakeGame({ armv7 = machO(), info = {} } = {}) {
  const package32 = assetPackage(32, noise(300000, 32));
  const trimmed = Buffer.concat([noise(HEADER_OFFSET, 5), package32]);
  const assets = Buffer.concat([trimmed, assetPackage(64, noise(330000, 64)), Buffer.alloc(500)]);
  const infoPlist = plistXml({
    CFBundleDisplayName: "NBA 2K16",
    CFBundleIdentifier: "com.2ksports.nba2k16",
    CFBundleShortVersionString: "1.0.64923",
    ...info,
  });
  const executable = fat([
    { type: 12, subtype: 9, data: armv7 },
    { type: 12, subtype: 11, data: machO({ subtype: 11, seed: 2 }) },
    { type: 0x0100000c, subtype: 0, data: noise(1000, 3) },
  ]);
  const app = "Payload/NBA 2K16.app/";
  return {
    armv7, trimmed, infoPlist, app,
    files: [
      ["iTunesMetadata.plist", Buffer.from("account details")],
      [app + "Info.plist", infoPlist],
      [app + "NBA 2K16", executable],
      [app + "AppIcon29x29@2x.png", noise(100, 9), { store: true }],
      [app + "Assets.car", assets],
    ],
    expected: {
      bundleId: "com.2ksports.nba2k16",
      version: "1.0.64923",
      executable: "NBA 2K16",
      slice: { size: armv7.length, sha256: createHash("sha256").update(armv7).digest("hex") },
      assets: { fullSize: assets.length, headerOffset: HEADER_OFFSET, size: trimmed.length, crc32: crc32(trimmed) },
    },
  };
}
