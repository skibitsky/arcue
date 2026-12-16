const DIGITS = "0123456789abcdefghjkmnpqrstvwxyz";
const TIME_DIGITS = 10;
const RANDOM_BYTES = 10;

/** Fills the bytes with random values. */
export type RandomFill = (bytes: Uint8Array<ArrayBuffer>) => void;

const cryptoFill: RandomFill = (bytes) => crypto.getRandomValues(bytes);

/**
 * A new chat's id: "chat_" and a lowercase ULID, the time in milliseconds in its first ten digits and random bits in the
 * other sixteen. The window names a new chat itself, so its first message shows at once.
 */
export function newChatId(nowMs: number = Date.now(), fill: RandomFill = cryptoFill): string {
  let time = "";
  let rest = Math.max(0, Math.floor(nowMs));
  for (let index = 0; index < TIME_DIGITS; index++) {
    time = DIGITS.charAt(rest % 32) + time;
    rest = Math.floor(rest / 32);
  }
  const bytes = new Uint8Array(RANDOM_BYTES);
  fill(bytes);
  let bits = 0n;
  for (const byte of bytes) bits = (bits << 8n) | BigInt(byte);
  let random = "";
  for (let index = 0; index < 16; index++) {
    random = DIGITS.charAt(Number(bits & 31n)) + random;
    bits >>= 5n;
  }
  return `chat_${time}${random}`;
}
