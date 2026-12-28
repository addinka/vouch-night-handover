import { HandoverRequest, HotelConfig, RawEvent, ValidationError } from './types';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const OFFSET_RE = /^([+-])(\d{2}):(\d{2})$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

export function isValidCalendarDate(ymd: string): boolean {
  const m = DATE_RE.exec(ymd);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Parses a fixed UTC offset ("+08:00", "-05:00", "Z") or IANA timezone name
 * ("Asia/Singapore") into an offset in minutes at a given reference date.
 */
export function resolveTimezoneOffsetMinutes(timezone: string, referenceYmd = '2026-05-30'): number {
  const tz = timezone.trim();
  if (tz === 'Z' || tz === 'UTC') return 0;

  const offMatch = OFFSET_RE.exec(tz);
  if (offMatch) {
    const sign = offMatch[1] === '-' ? -1 : 1;
    const hours = Number(offMatch[2]);
    const mins = Number(offMatch[3]);
    if (hours > 14 || mins > 59) {
      throw new ValidationError('Invalid hotel.timezone offset', [`timezone "${tz}" is out of valid UTC offset range`]);
    }
    return sign * (hours * 60 + mins);
  }

  // Try IANA timezone name (e.g. "Asia/Singapore")
  try {
    const refDate = new Date(`${referenceYmd}T07:00:00Z`);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      timeZoneName: 'shortOffset',
    }).formatToParts(refDate);
    const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value || '';
    const gmtMatch = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(tzPart);
    if (tzPart === 'GMT' || tzPart === 'UTC') return 0;
    if (gmtMatch) {
      const sign = gmtMatch[1] === '-' ? -1 : 1;
      const hours = Number(gmtMatch[2]);
      const mins = Number(gmtMatch[3] || 0);
      return sign * (hours * 60 + mins);
    }
  } catch {
    // fall through to throw
  }

  throw new ValidationError('Invalid hotel.timezone', [
    `timezone "${tz}" must be a UTC offset like "+08:00" or a valid IANA timezone`,
  ]);
}

export function formatOffsetString(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/**
 * Returns the exact UTC epoch ms for `morningDate` at 07:00:00 in the hotel's timezone.
 */
export function getMorningCutoffMs(morningDate: string, offsetMinutes: number): number {
  const m = DATE_RE.exec(morningDate);
  if (!m) throw new ValidationError('Invalid morningDate format', ['morningDate must be YYYY-MM-DD']);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  // 07:00 local = 07:00 UTC minus offsetMinutes
  return Date.UTC(year, month - 1, day, 7, 0, 0, 0) - offsetMinutes * 60_000;
}

export function formatLocalIso(epochMs: number, offsetMinutes: number): string {
  const shifted = new Date(epochMs + offsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const mo = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const h = String(shifted.getUTCHours()).padStart(2, '0');
  const mi = String(shifted.getUTCMinutes()).padStart(2, '0');
  const s = String(shifted.getUTCSeconds()).padStart(2, '0');
  return `${y}-${mo}-${d}T${h}:${mi}:${s}${formatOffsetString(offsetMinutes)}`;
}

export function formatLocalYmd(epochMs: number, offsetMinutes: number): string {
  const shifted = new Date(epochMs + offsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const mo = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

export function addDaysYmd(ymd: string, deltaDays: number): string {
  const m = DATE_RE.exec(ymd);
  if (!m) return ymd;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

export function parseStrictTimestamp(ts: string): number | null {
  if (typeof ts !== 'string' || !ISO_TS_RE.test(ts.trim())) return null;
  const datePart = ts.trim().slice(0, 10);
  if (!isValidCalendarDate(datePart)) return null;
  const ms = Date.parse(ts.trim());
  return Number.isFinite(ms) ? ms : null;
}

export function validateHandoverRequest(body: unknown): {
  request: HandoverRequest;
  offsetMinutes: number;
  cutoffMs: number;
  cutoffIso: string;
} {
  const errors: string[] = [];

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be a JSON object', ['Expected an object with hotel, events, proseText, and morningDate']);
  }

  const raw = body as Record<string, unknown>;

  // 1. Validate morningDate
  if (typeof raw.morningDate !== 'string' || !isValidCalendarDate(raw.morningDate.trim())) {
    errors.push('morningDate must be a valid calendar date in YYYY-MM-DD format');
  }
  const morningDate = typeof raw.morningDate === 'string' ? raw.morningDate.trim() : '';

  // 2. Validate hotel
  let hotel: HotelConfig = { id: '', name: '', timezone: '+08:00' };
  let offsetMinutes = 0;
  if (!raw.hotel || typeof raw.hotel !== 'object' || Array.isArray(raw.hotel)) {
    errors.push('hotel must be an object containing id and timezone');
  } else {
    const h = raw.hotel as Record<string, unknown>;
    if (typeof h.id !== 'string' || !h.id.trim()) {
      errors.push('hotel.id must be a non-empty string');
    }
    if (h.name !== undefined && typeof h.name !== 'string') {
      errors.push('hotel.name must be a string');
    }
    if (typeof h.timezone !== 'string' || !h.timezone.trim()) {
      errors.push('hotel.timezone must be a non-empty string (e.g. "+08:00")');
    } else if (isValidCalendarDate(morningDate)) {
      try {
        offsetMinutes = resolveTimezoneOffsetMinutes(h.timezone, morningDate);
      } catch (err) {
        if (err instanceof ValidationError) {
          errors.push(...err.details);
        } else {
          errors.push('hotel.timezone is invalid');
        }
      }
    }
    if (h.rooms !== undefined && (typeof h.rooms !== 'number' || !Number.isFinite(h.rooms) || h.rooms < 0)) {
      errors.push('hotel.rooms must be a non-negative number');
    }
    hotel = {
      id: typeof h.id === 'string' ? h.id.trim() : '',
      name: typeof h.name === 'string' && h.name.trim() ? h.name.trim() : (typeof h.id === 'string' ? h.id.trim() : ''),
      timezone: typeof h.timezone === 'string' ? h.timezone.trim() : '',
      ...(typeof h.rooms === 'number' ? { rooms: h.rooms } : {}),
    };
  }

  // 3. Validate events
  const events: RawEvent[] = [];
  if (!Array.isArray(raw.events)) {
    errors.push('events must be an array');
  } else {
    const seenIds = new Set<string>();
    raw.events.forEach((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        errors.push(`events[${idx}] must be an object`);
        return;
      }
      const ev = item as Record<string, unknown>;
      if (typeof ev.id !== 'string' || !ev.id.trim()) {
        errors.push(`events[${idx}].id must be a non-empty string`);
      } else if (seenIds.has(ev.id.trim())) {
        errors.push(`events[${idx}].id "${ev.id.trim()}" is duplicated`);
      } else {
        seenIds.add(ev.id.trim());
      }
      if (typeof ev.timestamp !== 'string' || parseStrictTimestamp(ev.timestamp) === null) {
        errors.push(`events[${idx}].timestamp must be a valid ISO-8601 timestamp with timezone (e.g. "2026-05-29T23:40:00+08:00")`);
      }
      if (typeof ev.description !== 'string' || !ev.description.trim()) {
        errors.push(`events[${idx}].description must be a non-empty string`);
      }
      if (ev.room !== undefined && ev.room !== null && typeof ev.room !== 'string' && typeof ev.room !== 'number') {
        errors.push(`events[${idx}].room must be a string, number, or null`);
      }
      if (ev.guest !== undefined && ev.guest !== null && typeof ev.guest !== 'string') {
        errors.push(`events[${idx}].guest must be a string or null`);
      }
      if (ev.type !== undefined && ev.type !== null && typeof ev.type !== 'string') {
        errors.push(`events[${idx}].type must be a string`);
      }
      if (ev.status !== undefined && ev.status !== null && typeof ev.status !== 'string') {
        errors.push(`events[${idx}].status must be a string`);
      }

      if (errors.length < 30 && typeof ev.id === 'string' && typeof ev.timestamp === 'string' && typeof ev.description === 'string') {
        events.push({
          id: ev.id.trim(),
          timestamp: ev.timestamp.trim(),
          type: typeof ev.type === 'string' ? ev.type.trim() : 'note',
          room: ev.room === null || ev.room === undefined ? null : String(ev.room).trim() || null,
          guest: typeof ev.guest === 'string' && ev.guest.trim() ? ev.guest.trim() : null,
          description: ev.description,
          status: typeof ev.status === 'string' ? ev.status.trim() : undefined,
        });
      }
    });
  }

  // 4. Validate proseText
  if (raw.proseText !== undefined && typeof raw.proseText !== 'string') {
    errors.push('proseText must be a string');
  }
  const proseText = typeof raw.proseText === 'string' ? raw.proseText : '';

  if (errors.length > 0) {
    throw new ValidationError('Invalid handover request payload', errors, 400);
  }

  const cutoffMs = getMorningCutoffMs(morningDate, offsetMinutes);
  const cutoffIso = formatLocalIso(cutoffMs, offsetMinutes);

  return {
    request: { hotel, events, proseText, morningDate },
    offsetMinutes,
    cutoffMs,
    cutoffIso,
  };
}
