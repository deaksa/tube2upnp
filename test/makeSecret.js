// A screen id secret shaped like YouTube's: base64 of { 1: bytes, 2: { 1: seconds, 2: nanos } }.
const varint = (n) => {
  const out = [];
  while (n >= 128) { out.push((n % 128) | 128); n = Math.floor(n / 128); }
  out.push(n);
  return out;
};

export function makeSecret(seconds) {
  const id = Buffer.from('some-opaque-id-bytes-of-a-realistic-length.', 'latin1');
  const ts = Buffer.from([0x08, ...varint(seconds), 0x10, ...varint(131046000)]);
  return Buffer.concat([Buffer.from([0x0a, id.length]), id, Buffer.from([0x12, ts.length]), ts]).toString('base64');
}
