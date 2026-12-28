import { NormalizedRecord } from './types';
import { addDaysYmd, formatLocalIso, isValidCalendarDate } from './validation';

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

interface ShiftSection {
  header: string;
  nightYmd: string;
  morningYmd: string;
  body: string;
}

/**
 * Parses a date expression from a markdown shift header such as:
 * - "Night of Wed 27 May → morning Thu 28 May"
 * - "Night of 2026-05-27 -> 2026-05-28"
 * - "May 27 - May 28"
 */
function parseHeaderShiftDates(
  header: string,
  defaultYear: number,
  fallbackMorningYmd: string
): { nightYmd: string; morningYmd: string } {
  // 1. Explicit ISO dates (YYYY-MM-DD)
  const isoDates = header.match(/\b\d{4}-\d{2}-\d{2}\b/g);
  if (isoDates && isoDates.length >= 2 && isValidCalendarDate(isoDates[0]) && isValidCalendarDate(isoDates[1])) {
    return { nightYmd: isoDates[0], morningYmd: isoDates[1] };
  }
  if (isoDates && isoDates.length === 1 && isValidCalendarDate(isoDates[0])) {
    const isMorning = /morning/i.test(header);
    return isMorning
      ? { nightYmd: addDaysYmd(isoDates[0], -1), morningYmd: isoDates[0] }
      : { nightYmd: isoDates[0], morningYmd: addDaysYmd(isoDates[0], 1) };
  }

  // 2. Day + Month pairs ("27 May", "May 27", optional year)
  const foundYmds: string[] = [];
  const dmRe = /\b(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+(\d{4}))?\b/gi;
  const mdRe = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:,?\s+(\d{4}))?\b/gi;

  let m: RegExpExecArray | null;
  while ((m = dmRe.exec(header)) !== null) {
    const day = Number(m[1]);
    const mo = MONTHS[m[2].toLowerCase()];
    const yr = m[3] ? Number(m[3]) : defaultYear;
    const ymd = `${yr}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (isValidCalendarDate(ymd)) foundYmds.push(ymd);
  }
  if (!foundYmds.length) {
    while ((m = mdRe.exec(header)) !== null) {
      const mo = MONTHS[m[1].toLowerCase()];
      const day = Number(m[2]);
      const yr = m[3] ? Number(m[3]) : defaultYear;
      const ymd = `${yr}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (isValidCalendarDate(ymd)) foundYmds.push(ymd);
    }
  }

  if (foundYmds.length >= 2) {
    return { nightYmd: foundYmds[0], morningYmd: foundYmds[1] };
  }
  if (foundYmds.length === 1) {
    return { nightYmd: foundYmds[0], morningYmd: addDaysYmd(foundYmds[0], 1) };
  }

  return {
    nightYmd: addDaysYmd(fallbackMorningYmd, -1),
    morningYmd: fallbackMorningYmd,
  };
}

function splitIntoShiftSections(
  proseText: string,
  defaultYear: number,
  fallbackMorningYmd: string
): ShiftSection[] {
  const lines = proseText.replace(/\r\n/g, '\n').split('\n');
  const sections: ShiftSection[] = [];
  let curHeader = '';
  let curLines: string[] = [];

  for (const line of lines) {
    if (/^##\s+/.test(line.trim())) {
      if (curLines.join('\n').trim()) {
        const dates = parseHeaderShiftDates(curHeader, defaultYear, fallbackMorningYmd);
        sections.push({ header: curHeader, ...dates, body: curLines.join('\n') });
      }
      curHeader = line.trim().replace(/^##\s+/, '');
      curLines = [];
    } else if (/^#\s+/.test(line.trim()) || /^>\s?/.test(line.trim()) || /^---+$/.test(line.trim())) {
      // Top-level document title, note blockquotes, horizontal rules: metadata only
      continue;
    } else {
      curLines.push(line);
    }
  }

  if (curLines.join('\n').trim()) {
    const dates = parseHeaderShiftDates(curHeader, defaultYear, fallbackMorningYmd);
    sections.push({ header: curHeader, ...dates, body: curLines.join('\n') });
  }

  return sections;
}

const META_ONLY_LINE_RE = /^(?:hi\s+all|hello\s+team|good\s+morning|few\s+things\s+to\s+pass\s+on|that'?s\s+(?:it|all)\s+from\s+me|thanks|cheers|sorry\s+if\s+messy)[,.!:\s]*$/i;

function isNonOperationalFiller(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (META_ONLY_LINE_RE.test(t)) return true;
  // Pure greeting / intro line with no room, issue, or operational content
  if (
    /^(?:hi\s+all|hello|covering\s+tonight)/i.test(t) &&
    !/\b\d{3,4}\b|leak|aircon|deposit|safe|wifi|no-show|passport|check-?in|machine|damage|complaint|保险箱|退房/i.test(t)
  ) {
    return true;
  }
  if (/^few\s+things\s+to\s+pass\s+on:?$/i.test(t)) return true;
  return false;
}

function extractEntryTimeMs(
  entryText: string,
  nightYmd: string,
  morningYmd: string,
  offsetMinutes: number,
  indexInSection: number
): number {
  // Look for explicit clock mention like "around 1am", "at 3:15am", "23:30", "2am"
  const ampm = /\b(?:around|at|~)?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(entryText);
  let hour = 2;
  let min = 15 + Math.min(40, indexInSection * 5);
  let useYmd = morningYmd;

  if (ampm) {
    let h = Number(ampm[1]);
    const m = Number(ampm[2] || 0);
    const mer = ampm[3].toLowerCase();
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    hour = h;
    min = m;
    useYmd = hour >= 18 ? nightYmd : morningYmd;
  } else {
    const h24 = /\b(2[0-3]|[01]?\d):([0-5]\d)\b/.exec(entryText);
    if (h24) {
      hour = Number(h24[1]);
      min = Number(h24[2]);
      useYmd = hour >= 18 ? nightYmd : morningYmd;
    }
  }

  const [y, mo, d] = useYmd.split('-').map(Number);
  return Date.UTC(y, mo - 1, d, hour, min, 0, 0) - offsetMinutes * 60_000;
}

export function extractRoomsFromText(text: string): string[] {
  const found = new Set<string>();
  // Explicit "room 112", "rm 205", "rooms 207, 210, 211", "208 房", "near 215"
  const roomListRe = /\b(?:rooms?|rm\.?)\s*#?\s*(\d{3,4}(?:\s*(?:,|&|and)\s*\d{3,4})*)/gi;
  let m: RegExpExecArray | null;
  while ((m = roomListRe.exec(text)) !== null) {
    const nums = m[1].match(/\d{3,4}/g) || [];
    nums.forEach((n) => found.add(n));
  }
  const zhRoomRe = /(\d{3,4})\s*房/g;
  while ((m = zhRoomRe.exec(text)) !== null) {
    found.add(m[1]);
  }
  // Leading room number like "309 — ...", "312 那个...", "in 210", "noticed 205 had", "in 115", "near 215"
  const contextualRe = /(?:^|\b(?:in|near|for|from|to|called|noticed|room|rm)\s+)(\d{3})(?!\s*(?:am|pm|sgd|usd|hrs?|hours?|days?|nights?|mins?|minutes?|ft|m\b|km\b))/gim;
  while ((m = contextualRe.exec(text)) !== null) {
    const n = Number(m[1]);
    if (n >= 100 && n <= 999 && n !== 500) found.add(m[1]);
  }
  return Array.from(found);
}

function detectLanguage(text: string): 'en' | 'zh' | 'id' | 'mixed' {
  const hasZh = /[\u4e00-\u9fff]/.test(text);
  const hasLatin = /[a-zA-Z]{3,}/.test(text);
  if (hasZh && hasLatin) return 'mixed';
  if (hasZh) return 'zh';
  if (/\b(?:kamar|tamu|bocor|paspor|rusak|selesai|belum)\b/i.test(text)) return 'id';
  return 'en';
}

export function parseProseLogs(
  proseText: string,
  offsetMinutes: number,
  anchorYear: number,
  fallbackMorningYmd: string
): NormalizedRecord[] {
  if (!proseText || !proseText.trim()) return [];

  const sections = splitIntoShiftSections(proseText, anchorYear, fallbackMorningYmd);
  const records: NormalizedRecord[] = [];
  let seq = 0;

  for (const sec of sections) {
    // Split into blocks separated by blank lines, and split bullet lines inside blocks
    const rawBlocks = sec.body.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
    let idxInSec = 0;

    for (const block of rawBlocks) {
      // Split multi-bullet blocks
      const items = block
        .split(/\n(?=[-*•]\s+|\d+\.\s+)/)
        .map((s) => s.replace(/^[-*•]\s+|^\d+\.\s+/, '').replace(/\s*\n\s*/g, ' ').trim())
        .filter(Boolean);

      for (let rawText of items) {
        if (isNonOperationalFiller(rawText)) continue;

        // Strip harmless sign-off prefix if followed by an operational note
        // e.g. "That's it from me. Coffee machine in the back is acting up too..."
        const strippedSignoff = rawText.replace(/^that'?s\s+(?:it|all)\s+from\s+me[.!\s]+/i, '').trim();
        if (!strippedSignoff) continue;
        // Preserve verbatim excerpt (keep original trimmed text for exact grounding!)
        const verbatim = rawText;

        seq += 1;
        idxInSec += 1;
        const tsMs = extractEntryTimeMs(verbatim, sec.nightYmd, sec.morningYmd, offsetMinutes, idxInSec);
        const rooms = extractRoomsFromText(verbatim);
        // Primary room is the first mentioned room UNLESS text is specifically about a corridor near a room
        const isCorridorOnly = /corridor|hallway|lobby/i.test(verbatim) && !/^room\s+\d+/i.test(verbatim);
        const primaryRoom = isCorridorOnly ? null : (rooms[0] || null);

        // Extract guest name if mentioned like "Mr Chen", "Ms Wong", "Mrs Tan"
        const guestMatch = /\b((?:Mr|Mrs|Ms|Miss|Dr)\.?\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/.exec(verbatim);
        const guest = guestMatch ? guestMatch[1] : null;

        records.push({
          id: `prose_${seq}`,
          kind: 'prose',
          timestamp: formatLocalIso(tsMs, offsetMinutes),
          timestampMs: tsMs,
          type: 'prose_entry',
          room: primaryRoom,
          roomsMentioned: rooms,
          guest,
          description: verbatim,
          status: 'unknown',
          shiftLabel: sec.header || `Night of ${sec.nightYmd} -> ${sec.morningYmd}`,
          language: detectLanguage(verbatim),
        });
      }
    }
  }

  return records;
}
