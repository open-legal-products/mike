/**
 * A QR code (ISO/IEC 18004) as an SVG, for the one thing here that needs one:
 * showing an authenticator's `otpauth://` link. Byte mode, error correction
 * level M, up to version 28 (1190 bytes, more than the longest address needs).
 */

/** Error correction codewords per block, and blocks, by version at level M. */
const CHECK_CODEWORDS = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26];
const MAX_VERSION = 28;
/** The two format bits of level M. */
const LEVEL_M = 0b00;
/**
 * The code names its own mask, so a reader takes any of the eight. Choosing
 * the one with the best pattern only matters for marginal print.
 */
const MASK = 0;
const masked = (x: number, y: number) => (x + y) % 2 === 0;

/** Codewords of a version, data and error correction together. */
function codewords(version: number): number {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const aligned = Math.floor(version / 7) + 2;
    modules -= (25 * aligned - 10) * aligned - 55;
    if (version >= 7) modules -= 36;
  }
  return Math.floor(modules / 8);
}

const dataCodewords = (version: number) => codewords(version) - CHECK_CODEWORDS[version] * BLOCKS[version];
const lengthBits = (version: number) => (version < 10 ? 8 : 16);

/** The message as the version's data codewords: mode, length, bytes, terminator, padding. */
function encodeData(bytes: Buffer, version: number): number[] {
  let bits = "0100" + bytes.length.toString(2).padStart(lengthBits(version), "0");
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  const capacity = dataCodewords(version) * 8;
  bits += "0".repeat(Math.min(4, capacity - bits.length));
  bits += "0".repeat((8 - (bits.length % 8)) % 8);
  const data = (bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2));
  for (let pad = 0xec; data.length < capacity / 8; pad ^= 0xec ^ 0x11) data.push(pad);
  return data;
}

/** Multiplication in GF(2^8) modulo x^8 + x^4 + x^3 + x^2 + 1. */
function multiply(x: number, y: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit -= 1) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((y >>> bit) & 1) * x;
  }
  return product;
}

/** The Reed-Solomon generator polynomial of `degree`, highest coefficient (1) left out. */
function generator(degree: number): number[] {
  const polynomial = [...Array<number>(degree - 1).fill(0), 1];
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      polynomial[j] = multiply(polynomial[j], root) ^ (polynomial[j + 1] ?? 0);
    }
    root = multiply(root, 2);
  }
  return polynomial;
}

function checkCodewords(data: number[], polynomial: number[]): number[] {
  const remainder = polynomial.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ (remainder.shift() as number);
    remainder.push(0);
    polynomial.forEach((coefficient, i) => (remainder[i] ^= multiply(coefficient, factor)));
  }
  return remainder;
}

/** Split into blocks, add each one's check codewords, and interleave them. */
function interleave(data: number[], version: number): number[] {
  const count = BLOCKS[version];
  const total = codewords(version);
  const checks = CHECK_CODEWORDS[version];
  const shortBlocks = count - (total % count);
  const shortLength = Math.floor(total / count) - checks;
  const polynomial = generator(checks);
  let offset = 0;
  const blocks = Array.from({ length: count }, (_, i) => {
    const length = shortLength + (i < shortBlocks ? 0 : 1);
    const block = data.slice(offset, (offset += length));
    return { block, check: checkCodewords(block, polynomial) };
  });
  const out: number[] = [];
  for (let i = 0; i <= shortLength; i += 1) for (const { block } of blocks) if (i < block.length) out.push(block[i]);
  for (let i = 0; i < checks; i += 1) for (const { check } of blocks) out.push(check[i]);
  return out;
}

function alignmentPositions(version: number, size: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const positions = [6];
  for (let at = size - 7; positions.length < count; at -= step) positions.splice(1, 0, at);
  return positions;
}

/** `value` followed by its BCH remainder. */
function withRemainder(value: number, divisor: number, bits: number): number {
  let remainder = value;
  for (let i = 0; i < bits; i += 1) remainder = (remainder << 1) ^ ((remainder >>> (bits - 1)) * divisor);
  return (value << bits) | remainder;
}

/** The modules of the smallest code that holds `text`, true for dark, by row. */
export function qrModules(text: string): boolean[][] {
  const bytes = Buffer.from(text, "utf8");
  let version = 1;
  while (4 + lengthBits(version) + bytes.length * 8 > dataCodewords(version) * 8) {
    version += 1;
    if (version > MAX_VERSION) throw new RangeError("Too long for a QR code");
  }
  const size = version * 4 + 17;
  // undefined until something is drawn there; what is left holds the data.
  const grid: (boolean | undefined)[][] = Array.from({ length: size }, () => Array<boolean | undefined>(size).fill(undefined));
  const set = (x: number, y: number, dark: boolean) => {
    if (x >= 0 && y >= 0 && x < size && y < size) grid[y][x] = dark;
  };

  for (let i = 0; i < size; i += 1) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // Finder patterns with their light separators.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, ring !== 2 && ring !== 4);
      }
    }
  }
  const aligned = alignmentPositions(version, size);
  const last = aligned.length - 1;
  aligned.forEach((cy, row) => aligned.forEach((cx, column) => {
    if ((row === 0 && column === 0) || (row === 0 && column === last) || (row === last && column === 0)) return;
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }));

  const format = withRemainder((LEVEL_M << 3) | MASK, 0x537, 10) ^ 0x5412;
  const formatBit = (i: number) => ((format >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i += 1) set(8, i, formatBit(i));
  set(8, 7, formatBit(6));
  set(8, 8, formatBit(7));
  set(7, 8, formatBit(8));
  for (let i = 9; i < 15; i += 1) set(14 - i, 8, formatBit(i));
  for (let i = 0; i < 8; i += 1) set(size - 1 - i, 8, formatBit(i));
  for (let i = 8; i < 15; i += 1) set(8, size - 15 + i, formatBit(i));
  set(8, size - 8, true);
  if (version >= 7) {
    const information = withRemainder(version, 0x1f25, 12);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((information >>> i) & 1) === 1;
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
      set(a, b, dark);
      set(b, a, dark);
    }
  }

  // Data goes up and down in columns two wide, from the right.
  const stream = interleave(encodeData(bytes, version), version);
  let bit = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical += 1) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - vertical : vertical;
      for (const x of [right, right - 1]) {
        if (grid[y][x] !== undefined) continue;
        const dark = bit < stream.length * 8 && ((stream[bit >>> 3] >>> (7 - (bit & 7))) & 1) === 1;
        grid[y][x] = dark !== masked(x, y);
        bit += 1;
      }
    }
  }
  return grid as boolean[][];
}

/** A data URI for an `<img>`, dark on white with the quiet zone readers need. */
export function qrDataUri(text: string): string {
  const modules = qrModules(text);
  const size = modules.length + 8;
  const path = modules
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : "")))
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path d="${path}"/></svg>`;
  return `data:image/svg+xml;utf-8,${encodeURIComponent(svg)}`;
}
