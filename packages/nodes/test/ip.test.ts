import { describe, expect, it } from 'vitest';
import { isBlockedAddress } from '../src/http/ip.js';

describe('isBlockedAddress — P0 Issue 1 (IPv6 SSRF bypass)', () => {
  it('blocks every address required by the security brief', () => {
    const mustBlock = [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254', // cloud metadata
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1', // the reported bypass: hex form of 127.0.0.1
    ];
    for (const ip of mustBlock) expect.soft(isBlockedAddress(ip), ip).toBe(true);
  });

  it('does not block legitimate public IPv4 and IPv6 addresses', () => {
    const mustAllow = [
      '8.8.8.8',
      '1.1.1.1',
      '93.184.216.34',
      '2606:4700:4700::1111', // Cloudflare public v6
      '2001:4860:4860::8888', // Google public v6
    ];
    for (const ip of mustAllow) expect.soft(isBlockedAddress(ip), ip).toBe(false);
  });

  describe('every textual spelling of the same mapped/compatible address blocks identically', () => {
    const spellingsOf127001 = [
      '::ffff:127.0.0.1', // dotted-decimal tail (already handled before this fix)
      '::ffff:7f00:1', // pure-hex tail, short form — the reported bypass
      '::ffff:7f00:0001', // pure-hex tail, zero-padded
      '0:0:0:0:0:ffff:7f00:1', // fully expanded, no "::" compression at all
      '::7f00:1', // deprecated "IPv4-compatible" form (no ffff marker)
    ];
    for (const ip of spellingsOf127001) {
      it(`blocks ${ip}`, () => expect(isBlockedAddress(ip)).toBe(true));
    }
  });

  it('blocks a metadata address spelled as IPv4-mapped IPv6, in both tail forms', () => {
    expect(isBlockedAddress('::ffff:169.254.169.254')).toBe(true);
    expect(isBlockedAddress('::ffff:a9fe:a9fe')).toBe(true); // 169.254.169.254 in hex: a9=169, fe=254
  });

  it('does not block a public IPv4 address spelled as IPv4-mapped IPv6', () => {
    expect(isBlockedAddress('::ffff:8.8.8.8')).toBe(false);
    expect(isBlockedAddress('::ffff:808:808')).toBe(false);
  });

  it('blocks loopback/unspecified even when written in fully expanded form (pre-existing string-matching gap)', () => {
    expect(isBlockedAddress('0:0:0:0:0:0:0:1')).toBe(true); // "::1" written out in full
    expect(isBlockedAddress('0:0:0:0:0:0:0:0')).toBe(true); // "::" written out in full
  });

  it('blocks link-local and unique-local ranges regardless of the trailing bits', () => {
    expect(isBlockedAddress('fe80::abcd:1234:5678:9abc')).toBe(true);
    expect(isBlockedAddress('fe80:0:0:0:0:0:0:1')).toBe(true);
    expect(isBlockedAddress('fd00::1')).toBe(true); // fc00::/7 covers fc00 AND fd00
  });

  it('blocks the NAT64 well-known prefix', () => {
    expect(isBlockedAddress('64:ff9b::7f00:1')).toBe(true);
  });

  it('does not block a public IPv6 address that merely shares a prefix byte with a blocked range', () => {
    // fe00::/8-ish neighbours that are NOT fe80::/10 or ff00::/8 must stay allowed.
    expect(isBlockedAddress('fec0::1')).toBe(false); // outside fe80::/10 (site-local, deprecated but not in our blocklist)
  });

  it('treats a non-IP hostname as blocked (fail closed)', () => {
    expect(isBlockedAddress('not-an-ip')).toBe(true);
    expect(isBlockedAddress('')).toBe(true);
  });
});

describe('isBlockedAddress — second-round Finding 3 (6to4, Teredo, and NAT64 reclassification)', () => {
  describe('NAT64 (64:ff9b::/96) — reclassified by embedded IPv4, not blanket-blocked', () => {
    it('blocks NAT64 encoding a private IPv4 address (64:ff9b::a00:1 → 10.0.0.1)', () => {
      expect(isBlockedAddress('64:ff9b::a00:1')).toBe(true);
    });
    it('blocks NAT64 encoding the metadata address (64:ff9b::a9fe:a9fe → 169.254.169.254)', () => {
      expect(isBlockedAddress('64:ff9b::a9fe:a9fe')).toBe(true);
    });
    it('does NOT block NAT64 encoding a genuinely public IPv4 address (64:ff9b::808:808 → 8.8.8.8)', () => {
      expect(isBlockedAddress('64:ff9b::808:808')).toBe(false);
    });
  });

  describe('6to4 (2002::/16) — reclassified by embedded IPv4, not blanket-blocked', () => {
    it('blocks 6to4 encoding a private IPv4 address (2002:a00:1:: → 10.0.0.1)', () => {
      expect(isBlockedAddress('2002:a00:1::')).toBe(true);
    });
    it('blocks 6to4 encoding the metadata address (2002:a9fe:a9fe:: → 169.254.169.254)', () => {
      expect(isBlockedAddress('2002:a9fe:a9fe::')).toBe(true);
    });
    it('does NOT block 6to4 encoding a genuinely public IPv4 address (2002:808:808:: → 8.8.8.8)', () => {
      expect(isBlockedAddress('2002:808:808::')).toBe(false);
    });
  });

  describe('Teredo (2001:0000::/32) — both the server and the de-obfuscated client address are checked', () => {
    it('blocks when the obfuscated client field decodes to the metadata address (server is public 1.2.3.4)', () => {
      // client 169.254.169.254 XORed with 0xffff per 16-bit half → 5601:5601
      expect(isBlockedAddress('2001:0:102:304:0:0:5601:5601')).toBe(true);
    });
    it('blocks when the (unobfuscated) Teredo server field itself is loopback, even if the client is public', () => {
      // server 127.0.0.1 → 7f00:1 (plain); client 8.8.8.8 XORed → f7f7:f7f7
      expect(isBlockedAddress('2001:0:7f00:1:0:0:f7f7:f7f7')).toBe(true);
    });
    it('does NOT block a Teredo address whose server and de-obfuscated client are both public', () => {
      // server 1.2.3.4 (plain); client 8.8.8.8 XORed → f7f7:f7f7
      expect(isBlockedAddress('2001:0:102:304:0:0:f7f7:f7f7')).toBe(false);
    });
  });

  it('does not false-positive the IPv6 documentation prefix (2001:db8::/32) as Teredo', () => {
    // groups[1] must be exactly 0 for Teredo (2001:0000::/32); 2001:db8:: has groups[1]=0xdb8.
    expect(isBlockedAddress('2001:db8::1')).toBe(false);
  });
});
