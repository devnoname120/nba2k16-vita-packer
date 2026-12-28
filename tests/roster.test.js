import assert from "node:assert/strict";
import { test } from "node:test";
import { ANDROID_CODES, IOS_CODES, RosterError, convertRoster, packRoster, unpackRoster } from "../roster.js";

/* Tables 2 and 3 hold players, table 9 one team; the rest are empty. */
function body(codes, roles = [3, 0, 5]) {
  const at = 46 * 12;
  const data = Buffer.alloc(at + roles.length * 492 + 760, "T");
  const tables = { 2: [2, at], 3: [1, at + 984], 9: [1, at + 1476] };
  codes.forEach((code, i) => {
    const [count, start] = tables[i] ?? [0, 0];
    data.writeUInt32LE(count, 12 * i);
    data.writeUInt32LE(count ? start - (12 * i + 4) + 1 : 0, 12 * i + 4);
    data.writeUInt32LE(code, 12 * i + 8);
  });
  roles.forEach((role, i) => {
    data.fill(i + 1, at + i * 492, at + (i + 1) * 492);
    data.set([0, 0, role, 0], at + i * 492 + 118);
  });
  return data;
}

function iff(data, trailer = Buffer.from("trailer")) {
  const header = Buffer.alloc(0x54);
  header.writeUInt32LE(0xff3bef94, 0);
  header.writeUInt32LE(0x54, 4);
  header.writeUInt32LE(1, 16);
  header.writeUInt32LE(13, 20);
  [0xbb05a9c1, 0xbb05a9c1, 32, data.length, 6, 0x54, 0, 0].forEach((n, i) => header.writeUInt32LE(n, 32 + 4 * i));
  return packRoster({ header: new Uint8Array(header), entry: 32, body: new Uint8Array(data), trailer: new Uint8Array(trailer) });
}

test("an Android roster's codes and roles change, and nothing else", async () => {
  const { output, players, teams } = await convertRoster(await iff(body(ANDROID_CODES)));
  assert.deepEqual([players, teams], [2, 1]);
  const expected = body(IOS_CODES);
  [3, 0, 5].forEach((role, i) => expected.set([role, 0, 0], 46 * 12 + i * 492 + 118));
  const result = await unpackRoster(output);
  assert.deepEqual(Buffer.from(result.body), expected);
  assert.equal(Buffer.from(result.trailer).toString(), "trailer");
});

test("other files are refused with a reason", async () => {
  const good = await iff(body(ANDROID_CODES));
  const damaged = good.slice();
  damaged[0x80] ^= 0xff;
  const outside = body(ANDROID_CODES);
  outside.writeUInt32LE(5000, 24);
  for (const [data, words] of [
    [await iff(body(IOS_CODES)), /already an iOS roster/],
    [new Uint8Array(0), /not an NBA 2K16/],
    [new Uint8Array(300), /not an NBA 2K16/],
    [await iff(body(Array(46).fill(1))), /Android version/],
    [damaged, /damaged/],
    [good.slice(0, 200), /not a roster/],
    [await iff(outside), /damaged/],
    [await iff(body(ANDROID_CODES, [3, 77, 5])), /unexpected player/],
  ]) {
    await assert.rejects(convertRoster(data), (error) => error instanceof RosterError && words.test(error.message));
  }
});
