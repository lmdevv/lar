import type { LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";

const special = new BlockList();

for (const [address, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["168.63.129.16", 32], // Azure platform services
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  special.addSubnet(address, bits);
}

for (const [address, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  special.addSubnet(address, bits, "ipv6");
}

// Only global unicast IPv6, which also rules out mapped IPv4, NAT64, unique-local and link-local.
const unicast = new BlockList();

unicast.addSubnet("2000::", 3, "ipv6");

/**
 * Whether the service may dial this address on behalf of outside input: a public unicast
 * address whose family matches its text, with no IPv6 zone ID.
 */
export const isPublicAddress = ({ address, family }: LookupAddress): boolean => {
  if (address.includes("%") || isIP(address) !== family) return false;

  return family === 4
    ? !special.check(address)
    : family === 6 && unicast.check(address, "ipv6") && !special.check(address, "ipv6");
};
