/* Turns an NBA 2K16 Android roster.iff (0.0.29) into one the iOS game, and so the PS Vita port, reads.
 *
 * Both games keep the same roster: a directory of 46 tables (count, relative pointer, type code) with the same
 * rows. Only two things differ: each table's type code, which follows the build, and a player's role on the team,
 * at byte 120 on Android and 118 on iOS. */

const MAGIC = 0xff3bef94;
const TABLES = 46;
const PLAYER_BYTES = 492;
const ANDROID_ROLE = 120;
const IOS_ROLE = 118;
const MAX_BODY = 64 << 20;
/* Type codes by table, and how many tables in a row have each. */
const RUNS = [1, 1, 5, 1, 1, 1, 1, 5, 1, 1, 2, 1, 1, 3, 1, 1, 1, 5, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
const ANDROID = [
  0x3b1d5b15, 0xc93a5a4c, 0xe3c4992e, 0x6413745a, 0x66170916, 0x3a6b5f1c, 0x5f79e65f, 0x3bcf1e34,
  0x38a7180a, 0xf7e5d933, 0xee34feb9, 0x41813687, 0x72aa4acf, 0xc9cd6e19, 0x45b89137, 0x9338e760,
  0x1d846a3d, 0x00b424e7, 0x0d822880, 0x6fa50b9a, 0x2e9d4d24, 0xdffcccb1, 0xb6327a8f, 0x051b9a6d,
  0xb88a3dfa, 0xec43d8e1, 0xb8381968, 0xed5d091f, 0xf6cded53, 0x4083bfef, 0xb561501f,
];
const IOS = [
  0x3a1fcaac, 0x02f85b57, 0x18ae0a6e, 0x51fb82e9, 0x3e738ae3, 0x197484c2, 0xa9558655, 0xeb30db72,
  0x07baffa0, 0x688ac253, 0xd15090db, 0xc00a661d, 0xa2558f89, 0x483e8bd6, 0x66447921, 0xf5008392,
  0x85238606, 0x3c58580b, 0x50a99264, 0xbac1c76f, 0xdbd4b21b, 0xdab05cd3, 0x17703c11, 0x4c390e50,
  0x472920d8, 0x9e4db5e2, 0xaf2c6699, 0xa77790fd, 0x6f07b932, 0xc720d319, 0x1a76dcde,
];

export class RosterError extends Error {}

const spread = (codes) => codes.flatMap((code, i) => Array(RUNS[i]).fill(code));
export const ANDROID_CODES = spread(ANDROID);
export const IOS_CODES = spread(IOS);

const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

async function through(bytes, transform) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(transform)).arrayBuffer());
}

/* The file's header, where its resource entry is, its one block unpacked, and what follows the block. */
export async function unpackRoster(iff) {
  const v = view(iff);
  if (iff.length < 0x64 || v.getUint32(0, true) !== MAGIC) throw new RosterError("This is not an NBA 2K16 .iff file.");
  const headerSize = v.getUint32(4, true);
  const end = v.getUint32(8, false);
  const entry = 20 + v.getInt32(20, true) - 1;
  if (v.getUint32(16, true) !== 1 || entry <= 20 || entry > headerSize - 32 || headerSize > end || end > iff.length) {
    throw new RosterError("This .iff file is not a roster.");
  }
  const rawSize = v.getUint32(entry + 12, true);
  const offset = v.getUint32(entry + 20, true);
  const stored = v.getUint32(entry + 24, true);
  if (stored < 16 || offset !== headerSize || offset + stored !== end || v.getUint32(offset, false) !== 0x5a4c4942 ||
      v.getUint32(offset + 4, false) !== rawSize || v.getUint32(offset + 8, false) !== stored || rawSize > MAX_BODY) {
    throw new RosterError("This .iff file is not a roster.");
  }
  let body;
  try {
    body = await through(iff.subarray(offset + 16, end), new DecompressionStream("deflate"));
  } catch {
    throw new RosterError("The roster is damaged.");
  }
  if (body.length !== rawSize) throw new RosterError("The roster is damaged.");
  return { header: iff.slice(0, headerSize), entry, body, trailer: iff.slice(end) };
}

export async function packRoster({ header, entry, body, trailer }) {
  const packed = await through(body, new CompressionStream("deflate"));
  const out = new Uint8Array(header.length + 16 + packed.length + trailer.length);
  out.set(header);
  const v = view(out);
  v.setUint32(8, header.length + 16 + packed.length, false);
  v.setUint32(entry + 24, packed.length + 16, true);
  [0x5a4c4942, body.length, packed.length + 16, 6].forEach((n, i) => v.setUint32(header.length + 4 * i, n, false));
  out.set(packed, header.length + 16);
  out.set(trailer, header.length + 16 + packed.length);
  return out;
}

/* Changes `body` in place. Returns how many players and teams it holds. */
export function convertBody(body) {
  if (body.length < TABLES * 12) throw new RosterError("The roster is too short.");
  const v = view(body);
  const codes = Array.from({ length: TABLES }, (_, i) => v.getUint32(12 * i + 8, true));
  if (codes.every((code, i) => code === IOS_CODES[i])) {
    throw new RosterError("This is already an iOS roster. Use it as it is.");
  }
  if (!codes.every((code, i) => code === ANDROID_CODES[i])) {
    throw new RosterError("This roster is not from the Android version 0.0.29.");
  }
  for (let i = 0; i < TABLES; i++) {
    const count = v.getUint32(12 * i, true);
    if (codes[i] !== ANDROID[2] || !count) continue;
    const pointer = v.getUint32(12 * i + 4, true);
    const start = 12 * i + 4 + pointer - 1;
    if (!(pointer & 1) || start < TABLES * 12 || start + count * PLAYER_BYTES > body.length) {
      throw new RosterError("The roster is damaged.");
    }
    for (let row = start; row < start + count * PLAYER_BYTES; row += PLAYER_BYTES) {
      if (body[row + ANDROID_ROLE] > 5 || body[row + IOS_ROLE]) throw new RosterError("The roster has unexpected player data.");
      body[row + IOS_ROLE] = body[row + ANDROID_ROLE];
      body[row + ANDROID_ROLE] = 0;
    }
  }
  IOS_CODES.forEach((code, i) => v.setUint32(12 * i + 8, code, true));
  return { players: v.getUint32(24, true), teams: v.getUint32(108, true) };
}

export async function convertRoster(iff) {
  const roster = await unpackRoster(iff);
  const counts = convertBody(roster.body);
  return { ...counts, output: await packRoster(roster) };
}
