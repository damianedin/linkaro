import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** Nazwy usług w sieci Docker (mala_internal): nigdy nie mogą być celem pobrania. */
const INTERNAL_HOSTNAMES = new Set(['localhost', 'postgres', 'api', 'n8n', 'n8n-linkaro', 'nocodb']);

const ALLOWED_PORTS = new Set(['', '80', '443']);

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

/** Zwraca true dla adresów IPv4 niepublicznych: loopback, prywatne, link-local, CGNAT, multicast, „this network”. */
export function isPrivateIPv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

/** Zwraca true dla adresów IPv6 niepublicznych (loopback, unique-local, link-local, mapowane IPv4 prywatne). */
export function isPrivateIPv6(address: string): boolean {
  const value = address.toLowerCase();
  if (value === '::' || value === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped?.[1]) return isPrivateIPv4(mapped[1]);
  if (/^f[cd]/.test(value)) return true;
  if (/^fe[89ab]/.test(value)) return true;
  if (value.startsWith('ff')) return true;
  return false;
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPrivateIPv4(address);
  if (family === 6) return isPrivateIPv6(address);
  return true;
}

/** Sprawdza sam adres URL (bez DNS): schemat, port, nazwa hosta i literały IP. */
export function assertPlausiblePublicUrl(url: URL): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError('Dozwolone są tylko protokoły http i https');
  }
  if (url.username || url.password) throw new UnsafeUrlError('URL z danymi logowania jest odrzucany');
  if (!ALLOWED_PORTS.has(url.port)) throw new UnsafeUrlError('Niedozwolony port');
  const host = url.hostname.toLowerCase();
  if (INTERNAL_HOSTNAMES.has(host) || !host.includes('.')) throw new UnsafeUrlError('Host wewnętrzny jest zablokowany');
  if (isIP(host) !== 0 && isPrivateAddress(host)) throw new UnsafeUrlError('Adres IP niepubliczny jest zablokowany');
}

interface LookupAddress {
  address: string;
  family: number;
}

type LookupFn = (hostname: string) => Promise<LookupAddress[]>;

/**
 * Rozwiązuje nazwę i odrzuca hosta, jeśli którykolwiek z jego adresów jest niepubliczny.
 * Wywoływane przed każdym żądaniem, także po przekierowaniu. Ograniczenie: między sprawdzeniem a połączeniem
 * może nastąpić zmiana DNS (DNS rebinding); pełne zabezpieczenie wymagałoby połączenia po zweryfikowanym IP.
 */
export async function assertResolvesToPublic(hostname: string, lookupFn: LookupFn = async (h) => dnsLookup(h, { all: true })): Promise<void> {
  if (isIP(hostname) !== 0) {
    if (isPrivateAddress(hostname)) throw new UnsafeUrlError('Adres IP niepubliczny jest zablokowany');
    return;
  }
  let addresses: LookupAddress[];
  try {
    addresses = await lookupFn(hostname);
  } catch {
    throw new UnsafeUrlError('Nie udało się rozwiązać nazwy');
  }
  if (addresses.length === 0) throw new UnsafeUrlError('Brak adresów DNS');
  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new UnsafeUrlError('Nazwa wskazuje na adres niepubliczny');
  }
}
