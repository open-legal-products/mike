import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { qrDataUri, qrModules } from "../qr";

// Every code here was read back by a decoder that is not ours (macOS's Vision
// framework) when it was recorded; the test keeps them as they were then.
const A = `
#######.....#.#######
#.....#.###.#.#.....#
#.###.#...##..#.###.#
#.###.#..#..#.#.###.#
#.###.#.#.#.#.#.###.#
#.....#..##.#.#.....#
#######.#.#.#.#######
...........##........
#.#.#.#..#.#....#..#.
.##..#.####...#...##.
...#.##.#...#...#...#
#.......##....#...#..
#....##.#...#.#.#.#.#
........#..#.#.#.#.##
#######....#.###.####
#.....#..#.###.###...
#.###.#.#..#.###.##.#
#.###.#.......#...##.
#.###.#.#...#...#...#
#.....#..##...#...##.
#######.##..#.#.#.###`.trim();
/** Length of text, modules per side, and a digest of the modules: versions 3 to 28. */
const RECORDED = [
  [30, 29, "bc718b0b66771d88"], [60, 33, "2a0c2221196b09ac"], [100, 41, "230481e68a0539e5"], [150, 49, "40549eef376983c7"],
  [200, 57, "1492350e723a4c0f"], [260, 65, "a0d648d58be88d7b"], [330, 69, "67d07391a21aab66"], [420, 81, "ed59dde9981b81e1"],
  [500, 85, "2db9e39d15ace786"], [600, 93, "84acb2038c21fe65"], [700, 101, "4a7df0ea9243ccef"], [800, 109, "80eb9e4fc1b5e87c"],
  [900, 113, "000df02c72018b97"], [990, 117, "c90f0107104b582d"], [1050, 121, "914377ca555a3e6c"], [1120, 125, "de6c4c44393ef714"],
  [1190, 129, "392afada3483acd4"],
] as const;

/** The longest kind of text these are drawn for: an authenticator's setup link. */
const totpUri = (secret: string, account: string) =>
  `otpauth://totp/${encodeURIComponent(`Mike:${account}`)}?algorithm=SHA1&digits=6&issuer=Mike&period=30&secret=${secret}`;

const digest = (text: string) =>
  createHash("sha256").update(qrModules(text).map((row) => row.map(Number).join("")).join("\n")).digest("hex").slice(0, 16);

describe("QR codes", () => {
  it("are the ones a decoder read", () => {
    expect(qrModules("a").map((row) => row.map((dark) => (dark ? "#" : ".")).join("")).join("\n")).toBe(A);
    expect(digest(totpUri("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", "lawyer@example.test"))).toBe("ea81c1a281897146");
    for (const [length, size, expected] of RECORDED) {
      const text = `${"x".repeat(length - 3)}end`;
      expect(qrModules(text)).toHaveLength(size);
      expect(digest(text), String(length)).toBe(expected);
    }
  });

  it("hold the longest address an account can have, and refuse what does not fit", () => {
    // 320 characters (emailSchema), all of the kind a link needs three for.
    const longest = totpUri("A".repeat(32), "+".repeat(320));
    expect(longest.length).toBeGreaterThan(1000);
    expect(() => qrModules(longest)).not.toThrow();
    expect(() => qrModules("x".repeat(1191))).toThrow(RangeError);
  });

  it("are drawn as an image that needs nothing from elsewhere", () => {
    const uri = qrDataUri("a");
    expect(uri).toMatch(/^data:image\/svg\+xml;utf-8,/);
    const svg = decodeURIComponent(uri.slice(uri.indexOf(",") + 1));
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 29 29"/);
    expect(svg.match(/M\d+ \d+h1v1h-1z/g)).toHaveLength(A.replace(/[^#]/g, "").length);
    expect(svg).not.toMatch(/script|href|url\(/);
  });
});
