import { createHmac } from "node:crypto";

/** An authenticator app (RFC 6238), as people use one: written apart from the code under test. */
export const totpStep = (now = Date.now()) => Math.floor(now / 30_000);
export function totpCode(secret: string, step: number): string {
  const bits = [...secret.toUpperCase().replace(/=+$/, "")].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const value = mac.readUInt32BE(mac[19] & 15) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, "0");
}
