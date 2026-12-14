/** Token agenta używany w robots.txt. Bez danych kontaktowych operatora (zob. fetcher.ts). */
export const BOT_TOKEN = 'placeholder-bot-ua';

interface Rule {
  allow: boolean;
  path: string;
}

/** Wybiera grupę reguł: dopasowany token ma pierwszeństwo, w przeciwnym razie grupa `*`. */
function parseGroups(text: string): Map<string, Rule[]> {
  const groups = new Map<string, Rule[]>();
  let currentAgents: string[] = [];
  let collectingAgents = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, '').trim();
    if (line === '') {
      currentAgents = [];
      collectingAgents = false;
      continue;
    }
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();

    if (field === 'user-agent') {
      if (!collectingAgents) {
        currentAgents = [];
        collectingAgents = true;
      }
      const agent = value.toLowerCase();
      currentAgents.push(agent);
      if (!groups.has(agent)) groups.set(agent, []);
    } else if (field === 'allow' || field === 'disallow') {
      collectingAgents = false;
      if (currentAgents.length === 0) continue;
      if (value === '') continue;
      for (const agent of currentAgents) {
        groups.get(agent)?.push({ allow: field === 'allow', path: value });
      }
    }
  }
  return groups;
}

/** Dopasowanie prefiksowe z obsługą `*` i `$` (wg RFC 9309). Zwraca długość dopasowania lub -1. */
function matchLength(pattern: string, path: string): number {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = new RegExp(
    `^${body.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}`,
  );
  const match = regex.exec(path);
  if (!match) return -1;
  if (anchored && match[0].length !== path.length) return -1;
  return match[0].length;
}

/**
 * Czy ścieżka wolno do pobrania według robots.txt. Brak pliku (pusty tekst) oznacza zgodę.
 * Najdłuższe dopasowanie wygrywa; przy remisie wygrywa Allow.
 */
export function isPathAllowed(robotsTxt: string | null, path: string): boolean {
  if (robotsTxt === null || robotsTxt.trim() === '') return true;
  const groups = parseGroups(robotsTxt);
  const rules = groups.get(BOT_TOKEN) ?? groups.get('*') ?? [];
  let best: Rule | null = null;
  let bestLength = -1;
  for (const rule of rules) {
    const length = matchLength(rule.path, path);
    if (length < 0) continue;
    if (length > bestLength || (length === bestLength && rule.allow)) {
      best = rule;
      bestLength = length;
    }
  }
  return best === null || best.allow;
}
