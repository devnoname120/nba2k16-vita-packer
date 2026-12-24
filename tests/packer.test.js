import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import * as zlib from "node:zlib";
import { PackError, buildPsarc, crc32, inspectIpa, md5, plistStrings, psarcHead } from "../packer.js";
import { fakeGame, fat, machO, noise, zip } from "./fake_ipa.js";

const blobOf = (buffer) => new Blob([buffer]);

async function pack(ipa, expected) {
  const blob = blobOf(ipa);
  const plan = await inspectIpa(blob, expected);
  const chunks = [];
  const seen = [];
  const report = await buildPsarc(blob, plan, async (bytes) => { chunks.push(Buffer.from(bytes)); }, (f) => seen.push(f));
  return { psarc: Buffer.concat(chunks), report, plan, seen };
}

/* Reads an archive the way the loader does (source/reimpl/psarc.c in mach-o-vita). */
function readPsarc(data) {
  assert.equal(data.toString("latin1", 0, 4), "PSAR");
  assert.deepEqual([data.readUInt16BE(4), data.readUInt16BE(6), data.toString("latin1", 8, 12)], [1, 4, "zlib"]);
  const [toc, entrySize, count, blockSize, flags] = [12, 16, 20, 24, 28].map((at) => data.readUInt32BE(at));
  assert.deepEqual([entrySize, blockSize, flags], [30, 65536, 0]);
  const blocks = [];
  for (let at = 32 + count * 30; at < toc; at += 2) blocks.push(data.readUInt16BE(at) || blockSize);
  const entries = [];
  for (let i = 0; i < count; i++) {
    const at = 32 + i * 30;
    const [first, size, offset] = [data.readUInt32BE(at + 16), data.readUIntBE(at + 20, 5), data.readUIntBE(at + 25, 5)];
    const stored = blocks.slice(first, first + Math.ceil(size / blockSize)).reduce((a, b) => a + b, 0);
    assert.equal(stored, size);
    assert.ok(offset >= toc && offset + size <= data.length);
    entries.push({ digest: data.subarray(at, at + 16), data: data.subarray(offset, offset + size) });
  }
  const names = entries[0].data.toString().split("\n");
  assert.equal(names.length, count - 1);
  assert.deepEqual(entries[0].digest, Buffer.alloc(16));
  return new Map(names.map((name, i) => {
    assert.deepEqual(entries[i + 1].digest, createHash("md5").update(name).digest());
    return [name, entries[i + 1].data];
  }));
}

async function rejects(files, expected, message) {
  await assert.rejects(pack(Buffer.isBuffer(files) ? files : zip(files), expected), (error) => {
    assert.ok(error instanceof PackError, String(error.stack));
    assert.match(error.message, message);
    return true;
  });
}

const replace = (files, name, data) => files.map((file) => (file[0].endsWith(name) ? [file[0], data] : file));

test("checksums match Node's", () => {
  for (const length of [0, 1, 7, 8, 9, 55, 56, 63, 64, 65, 1000]) {
    const data = noise(length, length + 1);
    assert.equal(crc32(data), zlib.crc32(data));
    const text = "ü".repeat(length % 7) + "a".repeat(length);
    assert.deepEqual(Buffer.from(md5(text)), createHash("md5").update(text).digest());
  }
  const data = noise(1003, 4);
  assert.equal(crc32(data.subarray(10), crc32(data.subarray(0, 10))), zlib.crc32(data));
});

for (const zip64 of [false, true]) {
  test(`packs only what the port reads (zip64: ${zip64})`, async () => {
    const game = fakeGame();
    const { psarc, report, plan, seen } = await pack(zip(game.files, { zip64 }), game.expected);
    const files = readPsarc(psarc);
    assert.deepEqual([...files.keys()], ["Assets.car", "Info.plist", "NBA 2K16"]);
    assert.ok(files.get("Assets.car").equals(game.trimmed));
    assert.ok(files.get("Info.plist").equals(game.infoPlist));
    assert.ok(files.get("NBA 2K16").equals(game.armv7));
    assert.equal(psarc.length, plan.size);
    assert.equal(report.outputBytes, plan.size);
    assert.equal(seen.at(-1), 1);
  });
}

test("accepts an executable that is already armv7 only, and stored entries", async () => {
  const game = fakeGame();
  const files = replace(game.files, "/NBA 2K16", game.armv7).map(([name, data]) => [name, data, { store: true }]);
  const { psarc } = await pack(zip(files), game.expected);
  assert.ok(readPsarc(psarc).get("NBA 2K16").equals(game.armv7));
});

test("sizes over 4 GiB fit the archive index", () => {
  const { head, size } = psarcHead([{ name: "a", size: 5 * 2 ** 32 + 3 }, { name: "b", size: 1 }]);
  const data = Buffer.from(head);
  assert.equal(data.readUIntBE(32 + 30 + 20, 5), 5 * 2 ** 32 + 3);
  assert.equal(data.readUIntBE(32 + 60 + 25, 5), size - 1);
});

test("reads XML and binary property lists", () => {
  assert.deepEqual(plistStrings(Buffer.from("<plist><dict><key>a</key><string>x &amp; y</string><key>n</key><true/></dict></plist>")), { a: "x & y" });
  // plistlib.dumps({"id": "com.example", "n": 3, "long": "A string of 20 chars", "u": "é✓"}, fmt=FMT_BINARY)
  const binary = Buffer.from(
    "YnBsaXN0MDDUAQIDBAUGBwhSaWRUbG9uZ1FuUXVbY29tLmV4YW1wbGVfEBRBIHN0cmluZyBvZiAyMCBjaGFycxADYgDpJxMIERQZGx0pQEIAAAAAAAABAQAAAAAAAAAJAAAAAAAAAAAAAAAAAAAARw==", "base64");
  assert.deepEqual(plistStrings(binary), { id: "com.example", long: "A string of 20 chars", u: "é✓" });
});

test("rejects files that are not the right IPA", async () => {
  const { files, expected } = fakeGame();
  const whole = zip(files);
  await rejects(Buffer.from("hello"), expected, /not a valid IPA/);
  await rejects(whole.subarray(0, whole.length - 4000), expected, /not a valid IPA/);
  await rejects([["readme.txt", Buffer.from("x")]], expected, /not an iOS app/);
  const other = fakeGame({ info: { CFBundleIdentifier: "com.other", CFBundleDisplayName: "Other" } });
  await rejects(other.files, expected, /is Other \(com\.other\), not NBA 2K16/);
  const old = fakeGame({ info: { CFBundleShortVersionString: "1.0.1" } });
  await rejects(old.files, expected, /build 1\.0\.1\. The Vita port needs v1\.06/);
  await rejects(files.filter(([name]) => !name.endsWith("Assets.car")), expected, /"Assets\.car" is missing/);
});

test("rejects the wrong executable", async () => {
  const { files, expected, armv7 } = fakeGame();
  const encrypted = fakeGame({ armv7: machO({ cryptid: 1 }) });
  await rejects(encrypted.files, expected, /still encrypted/);
  await rejects(replace(files, "/NBA 2K16", fat([{ type: 0x0100000c, subtype: 0, data: noise(1000, 3) }])), expected, /no 32-bit/);
  const patched = Buffer.from(armv7);
  patched[5000] ^= 1;
  await rejects(replace(files, "/NBA 2K16", patched), expected, /was modified/);
});

test("rejects damaged or changed game data", async () => {
  const { files, expected } = fakeGame();
  const assets = files.at(-1)[1];
  await rejects(replace(files, "Assets.car", assets.subarray(0, -1)), expected, /not the one from NBA 2K16 v1\.06/);
  const changed = Buffer.from(assets);
  changed[200000] ^= 1;
  await rejects(replace(files, "Assets.car", changed), expected, /damaged or was modified/);
  const whole = zip(files);
  const broken = Buffer.from(whole);
  broken.fill(0xff, whole.length - 300000, whole.length - 299000); // inside the deflated Assets.car
  await rejects(broken, expected, /damaged/);
  await rejects(files.map(([name, data]) => [name, data, { encrypted: true }]), expected, /cannot read/);
});
