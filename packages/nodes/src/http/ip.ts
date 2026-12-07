import net from 'node:net';

/**
 * Returns true for addresses an HTTP Request node must never reach by default:
 * loopback, private ranges, link-local (incl. cloud metadata 169.254.169.254),
 * carrier-grade NAT, multicast, reserved, and IPv6 equivalents — including every
 * textual spelling of an IPv4-mapped / IPv4-compatible IPv6 address (dotted-decimal
 * tail, pure hex tail, compressed or fully expanded), plus the IPv6 transition
 * mechanisms that carry an IPv4 address inside otherwise-global-looking bits:
 * NAT64 (64:ff9b::/96), 6to4 (2002::/16), and Teredo (2001:0000::/32, which
 * additionally obfuscates the client's address by XORing it with 0xffff).
 * For all of these the *embedded* IPv4 address is what's reclassified — a 6to4 or
 * NAT64 address encoding a genuinely public IPv4 address is left alone, since
 * blanket-blocking every address in these ranges would also block legitimate public
 * traffic that merely happens to be tunneled.
 *
 * Classification is done on the 128-bit value (8 numeric 16-bit groups), never on
 * the input string, so no alternate spelling of the same address can slip through.
 */
export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return isBlockedV4(address);
  if (family === 6) {
    const groups = parseIPv6Groups(address);
    if (!groups) return true; // couldn't parse → fail closed
    return isBlockedV6(groups);
  }
  return true; // not an IP at all → block
}

function isBlockedV4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return isBlockedV4Octets(parts[0], parts[1]);
}

function isBlockedV4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

/**
 * Expands any valid textual IPv6 address (`net.isIP` must already have confirmed
 * family 6) into 8 numeric 16-bit groups. Handles `::` compression, a dotted-decimal
 * IPv4 tail (`::ffff:127.0.0.1`), and full 8-group hex form (`0:0:0:0:0:ffff:7f00:1`)
 * identically — all three are the same address and must classify the same way.
 */
function parseIPv6Groups(address: string): number[] | null {
  if (net.isIP(address) !== 6) return null;
  let addr = address;
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

  // A trailing dotted-decimal IPv4 literal (e.g. "127.0.0.1" in "::ffff:127.0.0.1")
  // is rewritten into its two equivalent hex groups so the rest of the parser only
  // ever deals with plain hex groups.
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  let groupStrings: string[];
  const compressIdx = addr.indexOf('::');
  if (compressIdx !== -1) {
    if (addr.indexOf('::', compressIdx + 1) !== -1) return null; // more than one "::"
    const head = addr.slice(0, compressIdx);
    const tailPart = addr.slice(compressIdx + 2);
    const headGroups = head ? head.split(':') : [];
    const tailGroups = tailPart ? tailPart.split(':') : [];
    const missing = 8 - headGroups.length - tailGroups.length;
    if (missing < 0) return null;
    groupStrings = [...headGroups, ...Array(missing).fill('0'), ...tailGroups];
  } else {
    groupStrings = addr.split(':');
  }
  if (groupStrings.length !== 8) return null;

  const groups = groupStrings.map((g) => (g === '' ? NaN : parseInt(g, 16)));
  if (groups.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

function isBlockedV6(groups: number[]): boolean {
  const isZero = (n: number) => n === 0;

  if (groups.every(isZero)) return true; // ::  (unspecified)
  if (groups.slice(0, 7).every(isZero) && groups[7] === 1) return true; // ::1 (loopback)

  // IPv4-mapped (::ffff:a.b.c.d, any spelling) and the deprecated IPv4-compatible
  // form (::a.b.c.d) both carry the real IPv4 address in the last two groups.
  if (groups.slice(0, 5).every(isZero) && groups[5] === 0xffff) return isBlockedV4Octets(groups[6] >> 8, groups[6] & 0xff);
  if (groups.slice(0, 6).every(isZero)) return isBlockedV4Octets(groups[6] >> 8, groups[6] & 0xff);

  if ((groups[0] & 0xffc0) === 0xfe80) return true; // link-local, fe80::/10
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // unique local, fc00::/7
  if ((groups[0] & 0xff00) === 0xff00) return true; // multicast, ff00::/8

  // NAT64 well-known prefix (RFC 6052, 64:ff9b::/96): groups 2-5 are zero and the
  // embedded IPv4 lives in the last 32 bits. Reclassify that embedded address —
  // same treatment as IPv4-mapped above — rather than blocking the whole prefix, so
  // a NAT64 route to a genuinely public IPv4 address isn't blanket-denied. A custom
  // (non-well-known) NAT64 prefix can't be told apart from an ordinary global
  // address here, so it falls through to the public-IPv6 default below.
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every(isZero)) return isBlockedV4Octets(groups[6] >> 8, groups[6] & 0xff);

  // 6to4 (RFC 3056, 2002::/16): the embedded IPv4 address is the next 32 bits
  // (2002:WWXX:YYZZ::/48 encodes WW.XX.YY.ZZ). Reclassify it instead of blocking all
  // of 2002::/16 — most 6to4 addresses encode an ordinary public IPv4 address.
  if (groups[0] === 0x2002) return isBlockedV4Octets(groups[1] >> 8, groups[1] & 0xff);

  // Teredo (RFC 4380, 2001:0000::/32): carries two IPv4 addresses — the Teredo
  // server's (groups 2-3, plain) and the client's external address (groups 6-7,
  // XORed with 0xffff per field to obfuscate it from middleboxes). Either one
  // resolving to a blocked address must block the whole tunnel, since on a host
  // with Teredo enabled this is a real route to that address, not just a label.
  if (groups[0] === 0x2001 && groups[1] === 0) {
    if (isBlockedV4Octets(groups[2] >> 8, groups[2] & 0xff)) return true; // Teredo server
    const clientHi = groups[6] ^ 0xffff;
    const clientLo = groups[7] ^ 0xffff;
    if (isBlockedV4Octets(clientHi >> 8, clientHi & 0xff)) return true; // obfuscated client address
  }

  return false;
}
