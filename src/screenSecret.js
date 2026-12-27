// The age of the screen id secret yt-cast-receiver keeps for each session (see ytcrPatch.js).
//
// YouTube stops taking a secret after a while: in December 2026 one 14 days old had YouTube
// Music ignore the receiver's state again (the first track plays, the app shows 0:00 and a
// play button), exactly as without a secret, with no error anywhere. A new screen id fixed
// it. The secret is a base64 protobuf whose field 2 is the time it was made
// ({ 1: seconds, 2: nanos }), so its age can be read without asking YouTube.

/** Data store keys of the stored MDX contexts (screen id and secret): YouTube, YouTube Music. */
export const SCREEN_CONTEXT_KEYS = ['mdxContext.cl', 'mdxContext.m'];

function* fields(buf) {
  let i = 0;
  const varint = () => {
    let v = 0;
    for (let m = 1; ; m *= 128) {
      if (i >= buf.length) throw new Error('truncated');
      const b = buf[i++];
      v += (b & 127) * m;
      if (b < 128) return v;
    }
  };
  while (i < buf.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    switch (key % 8) {
      case 0: yield [field, varint()]; break;
      case 1: i += 8; break;
      case 2: { const len = varint(); yield [field, buf.subarray(i, i + len)]; i += len; break; }
      case 5: i += 4; break;
      default: throw new Error('unknown wire type');
    }
  }
}

/** When the secret was made (ms since the epoch), or null if it can't be read. */
export function secretCreatedAt(secret) {
  if (typeof secret !== 'string' || !secret) return null;
  try {
    for (const [field, value] of fields(Buffer.from(secret, 'base64'))) {
      if (field !== 2 || !Buffer.isBuffer(value)) continue;
      for (const [f, seconds] of fields(value)) {
        if (f === 1 && typeof seconds === 'number' && seconds > 0) return seconds * 1000;
      }
    }
  } catch {
    // Not what we expect: unknown age.
  }
  return null;
}
