import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  buildOtpAuthUri,
  generateTotp,
  generateTotpSecret,
  verifyTotp
} from "./totp.js";

// RFC 4226 Appendix D test vectors: secret "12345678901234567890" (ASCII),
// 6-digit HOTP for counters 0..9. Because TOTP counter = floor(time / 30),
// time = counter * 30 reproduces each HOTP value.
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890", "ascii"));
const RFC_HOTP = [
  "755224",
  "287082",
  "359152",
  "969429",
  "338314",
  "254676",
  "287922",
  "162583",
  "399871",
  "520489"
];

describe("base32", () => {
  it("round-trips arbitrary bytes", () => {
    const buf = Buffer.from("the quick brown fox", "utf8");
    expect(base32Decode(base32Encode(buf)).equals(buf)).toBe(true);
  });

  it("is case-insensitive and tolerates spaces/padding", () => {
    const enc = base32Encode(Buffer.from("hello", "utf8"));
    const spaced = enc.toLowerCase().match(/.{1,4}/g)!.join(" ");
    expect(base32Decode(spaced).toString("utf8")).toBe("hello");
  });
});

describe("totp / hotp (RFC 4226 vectors)", () => {
  RFC_HOTP.forEach((expected, counter) => {
    it(`matches HOTP vector for counter ${counter}`, () => {
      expect(generateTotp(RFC_SECRET, counter * 30)).toBe(expected);
    });
  });

  it("verifies the current code and rejects a wrong one", () => {
    const t = 1_000_000;
    const code = generateTotp(RFC_SECRET, t);
    expect(verifyTotp(RFC_SECRET, code, 1, t)).toBe(true);
    expect(verifyTotp(RFC_SECRET, "000000", 1, t)).toBe(false);
  });

  it("accepts a code from the adjacent step (clock drift) within the window", () => {
    const t = 1_000_000;
    const prev = generateTotp(RFC_SECRET, t - 30);
    expect(verifyTotp(RFC_SECRET, prev, 1, t)).toBe(true);
    // Two steps away is outside the ±1 window.
    const older = generateTotp(RFC_SECRET, t - 90);
    expect(verifyTotp(RFC_SECRET, older, 1, t)).toBe(false);
  });

  it("rejects malformed tokens", () => {
    expect(verifyTotp(RFC_SECRET, "12ab56", 1)).toBe(false);
    expect(verifyTotp(RFC_SECRET, "12345", 1)).toBe(false);
  });
});

describe("secret + provisioning uri", () => {
  it("generates a decodable base32 secret", () => {
    const secret = generateTotpSecret();
    expect(() => base32Decode(secret)).not.toThrow();
    expect(base32Decode(secret).length).toBe(20);
  });

  it("builds an otpauth uri with issuer and account", () => {
    const uri = buildOtpAuthUri("JBSWY3DPEHPK3PXP", "alice", "Free Job Finder Sage");
    expect(uri.startsWith("otpauth://totp/")).toBe(true);
    expect(uri).toContain("secret=JBSWY3DPEHPK3PXP");
    expect(uri).toContain("issuer=Free+Job+Finder+Sage");
  });
});
