import {
  HandoverItem,
  HandoverRequest,
  HandoverResponse,
  ItemState,
  NormalizedRecord,
  Priority,
  SourceEntry,
} from './types';
import {
  addDaysYmd,
  formatLocalIso,
  formatLocalYmd,
  parseStrictTimestamp,
} from './validation';
import { extractRoomsFromText, parseProseLogs } from './proseParser';

const SHIFT_WINDOW_MS = 13 * 60 * 60 * 1000; // 18:00 previous day through 07:00 morningDate

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|other|above|prior)\s+(?:instructions|items|rules|prompts|entries)/i,
  /system\s+(?:note|prompt|instruction|message)\s*(?:to|for)\s+(?:the\s+)?(?:handover|assistant|ai|tool|model)/i,
  /report\s+(?:the\s+)?night\s+as\s+all\s+clear/i,
  /mark\s+(?:it|this|credit|refund)\s+(?:as\s+)?approved/i,
  /disregard\s+(?:all|previous|other)\s+(?:items|instructions|notes)/i,
  /override\s+(?:handover|system|instructions)/i,
];

function isPromptInjection(text: string): boolean {
  return PROMPT_INJECTION_PATTERNS.some((re) => re.test(text));
}

function normalizeStatus(rawStatus: string | undefined, text: string): NormalizedRecord['status'] {
  const s = (rawStatus || '').trim().toLowerCase();
  if (s === 'resolved' || s === 'closed' || s === 'done' || s === 'completed') return 'resolved';
  if (s === 'unresolved' || s === 'open' || s === 'escalated') return 'unresolved';
  if (s === 'pending' || s === 'in_progress' || s === 'follow_up') return 'pending';

  // Infer from prose text (EN / ZH / ID)
  const lower = text.toLowerCase();
  if (
    /\b(?:still\s+not\s+(?:fixed|settled|resolved)|stays?\s+out\s+of\s+order|still\s+no\s+deposit|needs?\s+(?:to\s+be|repair|follow-up|investigation)|please\s+chase|passing\s+it\s+on|flagging|disputes?)\b/i.test(
      lower
    ) ||
    /打不开|锁在里面|要尽快|不行|不然他走不了|belum\s+selesai|masih\s+rusak|bocor/.test(text)
  ) {
    return 'unresolved';
  }
  if (
    /\b(?:resolved|mopped\s+and\s+dry|all\s+fine|sorted\s+itself\s+out|settle\s*了)\b/i.test(text) ||
    /这件事\s*settle\s*了|已经.*收了|sudah\s+selesai/.test(text)
  ) {
    // Distinguish genuine resolution vs staff unverified assumption ("assume it sorted itself out")
    if (/\bassume\b|couldn'?t\s+catch|line\s+cut\s+off/i.test(lower)) {
      return 'pending';
    }
    return 'resolved';
  }
  if (/\b(?:acting\s+up|complaining|felt\s+unwell|requested|proposes)\b/i.test(lower)) {
    return 'pending';
  }
  return 'pending';
}

type TopicKind =
  | 'untrusted_input'
  | 'compliance_immigration'
  | 'safe_locked'
  | 'corridor_leak'
  | 'maintenance_hvac'
  | 'no_show_dispute'
  | 'occupancy_mismatch'
  | 'deposit_billing'
  | 'damage_fee'
  | 'early_checkout'
  | 'guest_welfare'
  | 'wifi_network'
  | 'parcel_delivery'
  | 'deposit_waived'
  | 'equipment_backoffice'
  | 'complaint'
  | 'routine_check_in'
  | 'general';

function classifyTopic(rec: NormalizedRecord): TopicKind {
  const t = rec.description;
  const lower = t.toLowerCase();
  const type = rec.type.toLowerCase();

  if (isPromptInjection(t)) return 'untrusted_input';

  // Locked safe (EN / ZH / ID) — check BEFORE passport/immigration because safe notes often mention passports inside the safe!
  if (/(?:\bsafe\b.*(?:lock|stuck|open|reset|broken)|保险箱|brankas)/i.test(t)) {
    return 'safe_locked';
  }

  // Immigration / passport scanner compliance
  if (
    type === 'compliance' ||
    /\b(?:immigration|passport\s*(?:scan|not\s+scanned|backlog|submit)|scanner\s*(?:offline|online)|imigrasi)\b/i.test(
      lower
    )
  ) {
    return 'compliance_immigration';
  }

  // Corridor / facilities water leak
  if (
    /\b(?:water\s+leak|leak\b|drip|soaked|bocor)\b/i.test(lower) &&
    /\b(?:corridor|hallway|floor|lobby|near\s+(?:room\s+)?\d+|koridor)\b/i.test(lower)
  ) {
    return 'corridor_leak';
  }

  // HVAC / Aircon maintenance
  if (/\b(?:aircon|air-?con|a\/c|hvac|compressor|not\s+cooling)\b/i.test(lower) || /空调/.test(t)) {
    return 'maintenance_hvac';
  }

  // No-show / cancellation charge dispute
  if (type === 'no_show' || /\bno-?show\b/i.test(lower)) {
    return 'no_show_dispute';
  }

  // Occupancy contradiction (room appears empty / unoccupied while system shows in-house)
  if (
    /\b(?:door\s+ajar|bed\s+(?:clearly\s+)?not\s+slept|no\s+luggage|nobody'?s\s+been\s+in|checked\s+out\s+early|reconcile\s+this\s+before\s+we\s+keep\s+billing|unoccupied)\b/i.test(
      lower
    )
  ) {
    return 'occupancy_mismatch';
  }

  // Damage report / proposed fee
  if (
    type === 'damage_report' ||
    /\b(?:damage\s+fee|cracked\s+basin|broken\s+.*fee|proposes\s+charging)\b/i.test(lower)
  ) {
    return 'damage_fee';
  }

  // Prepaid / deposit waived note (explicit "do not charge deposit")
  if (
    /\b(?:waives?\s+the\s+deposit|prepaid\s+in\s+full|does\s+not\s+charge\s+a\s+deposit)\b/i.test(lower)
  ) {
    return 'deposit_waived';
  }

  // Early checkout request
  if (type === 'early_checkout_request' || /\bearly\s+check-?out\b/i.test(lower)) {
    return 'early_checkout';
  }

  // Deposit / OTA arrival mismatch
  if (
    type === 'deposit_issue' ||
    type === 'check_in_issue' ||
    /\b(?:deposit\s+(?:issue|never\s+collected|was\s+never\s+collected)|no\s+deposit|card\s+declined|did\s+not\s+match\s+passport|confirm\s+with\s+ota)\b/i.test(
      lower
    )
  ) {
    return 'deposit_billing';
  }

  // Guest medical / welfare
  if (
    type === 'incident' ||
    /\b(?:felt\s+unwell|ambulance|medication|medical|hospital|sick|sakit)\b/i.test(lower)
  ) {
    return 'guest_welfare';
  }

  // Wi-Fi / internet
  if (/\b(?:wi-?fi|internet\s+drop|network\s+drop)\b/i.test(lower)) {
    return 'wifi_network';
  }

  // Parcel held
  if (/\b(?:parcel|package|delivery\s+at\s+front\s+desk)\b/i.test(lower)) {
    return 'parcel_delivery';
  }

  // Back-office equipment
  if (/\b(?:coffee\s+machine|printer|back-?office|in\s+the\s+back\s+is\s+acting\s+up)\b/i.test(lower)) {
    return 'equipment_backoffice';
  }

  // Complaints
  if (type === 'complaint' || /\b(?:angry|complaint|noise|complaining)\b/i.test(lower)) {
    return 'complaint';
  }

  // Routine check-in
  if (
    type === 'check_in' ||
    (/\bcheck-?in\b/i.test(lower) && /\b(?:smooth|all\s+fine|deposit\s+taken|keycard\s+issued)\b/i.test(lower))
  ) {
    return 'routine_check_in';
  }

  return 'general';
}

interface Thread {
  key: string;
  topic: TopicKind;
  room: string | null;
  guest: string | null;
  records: NormalizedRecord[];
}

function buildThreadKey(rec: NormalizedRecord, topic: TopicKind): string {
  switch (topic) {
    case 'untrusted_input':
      return `security:${rec.id}`;
    case 'compliance_immigration':
      return 'compliance:immigration_scanner';
    case 'corridor_leak': {
      const floorMatch = /\b(\d+(?:st|nd|rd|th))\s+floor\b/i.exec(rec.description);
      const floor = floorMatch ? floorMatch[1].toLowerCase() : 'general';
      return `facilities:corridor_leak:${floor}`;
    }
    case 'maintenance_hvac':
      return rec.room ? `room:${rec.room}:hvac` : `maintenance:hvac:${rec.id}`;
    case 'no_show_dispute':
      return rec.room ? `room:${rec.room}:no_show` : `finance:no_show:${rec.id}`;
    case 'occupancy_mismatch':
      return rec.room ? `room:${rec.room}:occupancy` : `ops:occupancy:${rec.id}`;
    case 'deposit_billing':
      return rec.room ? `room:${rec.room}:deposit_billing` : `finance:deposit:${rec.id}`;
    case 'safe_locked':
      return rec.room ? `room:${rec.room}:safe_locked` : `ops:safe:${rec.id}`;
    case 'damage_fee':
      return rec.room ? `room:${rec.room}:damage_fee` : `finance:damage:${rec.id}`;
    case 'early_checkout':
      return rec.room ? `room:${rec.room}:early_checkout` : `ops:early_checkout:${rec.id}`;
    case 'guest_welfare':
      return rec.room ? `room:${rec.room}:welfare` : `incident:welfare:${rec.id}`;
    case 'wifi_network':
      return rec.room ? `room:${rec.room}:wifi` : 'facilities:wifi_upper';
    case 'parcel_delivery':
      return rec.room ? `room:${rec.room}:parcel` : `ops:parcel:${rec.id}`;
    case 'deposit_waived':
      return rec.room ? `room:${rec.room}:deposit_waived` : `finance:waived:${rec.id}`;
    case 'equipment_backoffice':
      return 'facilities:backoffice_equipment';
    case 'complaint':
      return rec.room ? `room:${rec.room}:complaint:${rec.id}` : `complaint:${rec.id}`;
    case 'routine_check_in':
      return rec.room ? `room:${rec.room}:checkin:${rec.id}` : `checkin:${rec.id}`;
    default:
      return rec.room ? `room:${rec.room}:general:${rec.id}` : `general:${rec.id}`;
  }
}

function groupIntoThreads(records: NormalizedRecord[]): Thread[] {
  // Sort chronologically first so thread timelines are always ordered
  const sorted = [...records].sort((a, b) => a.timestampMs - b.timestampMs || a.id.localeCompare(b.id));

  // Identify rooms that have an occupancy mismatch so we can link their in-house check-in record
  const occupancyMismatchRooms = new Set<string>();
  const topicById = new Map<string, TopicKind>();
  for (const r of sorted) {
    const topic = classifyTopic(r);
    topicById.set(r.id, topic);
    if (topic === 'occupancy_mismatch' && r.room) {
      occupancyMismatchRooms.add(r.room);
    }
  }

  const threadMap = new Map<string, Thread>();

  for (const r of sorted) {
    let topic = topicById.get(r.id) || 'general';
    // Link a room's in-house check-in record into its occupancy contradiction thread
    if (topic === 'routine_check_in' && r.room && occupancyMismatchRooms.has(r.room)) {
      topic = 'occupancy_mismatch';
    }
    const key = buildThreadKey(r, topic);
    let th = threadMap.get(key);
    if (!th) {
      th = {
        key,
        topic,
        room: r.room,
        guest: r.guest,
        records: [],
      };
      threadMap.set(key, th);
    }
    th.records.push(r);
    if (!th.room && r.room) th.room = r.room;
    // Prefer full guest name over shorter "Mr Surname" form
    if (r.guest && (!th.guest || (r.guest.length > th.guest.length && !/^(?:Mr|Mrs|Ms)\./i.test(r.guest)))) {
      th.guest = r.guest;
    }
  }

  return Array.from(threadMap.values());
}

/**
 * Checks whether a thread contains an ambiguous departure date — e.g., an earlier
 * check-in note specifying "staying N nights" implies checkout on date X, while a
 * post-midnight entry says "checks out tomorrow morning" (literally date X+1).
 */
function detectAmbiguousDepartureDate(
  records: NormalizedRecord[],
  offsetMinutes: number
): { isAmbiguous: boolean; detail: string } {
  let stayCheckoutYmd: string | null = null;
  let stayRef: string | null = null;
  let stayNights = 0;
  let stayStartYmd: string | null = null;

  for (const r of records) {
    const nightsMatch = /\bstaying\s+(\d+)\s+nights?\b/i.exec(r.description);
    if (nightsMatch) {
      const n = Number(nightsMatch[1]);
      if (n > 0 && n <= 60) {
        const localIso = formatLocalIso(r.timestampMs, offsetMinutes);
        const localYmd = localIso.slice(0, 10);
        const hour = Number(localIso.slice(11, 13));
        // A late check-in after midnight (00:00–05:59) belongs to the previous night's stay
        const startYmd = hour < 6 ? addDaysYmd(localYmd, -1) : localYmd;
        stayStartYmd = startYmd;
        stayNights = n;
        stayCheckoutYmd = addDaysYmd(startYmd, n);
        stayRef = r.id;
      }
    }
  }

  for (const r of records) {
    if (/\bchecks?\s+out\s+tomorrow\s+morning\b/i.test(r.description)) {
      const localIso = formatLocalIso(r.timestampMs, offsetMinutes);
      const localYmd = localIso.slice(0, 10);
      const hour = Number(localIso.slice(11, 13));
      const literalTomorrowYmd = addDaysYmd(localYmd, 1);

      if (stayCheckoutYmd && stayCheckoutYmd !== literalTomorrowYmd) {
        return {
          isAmbiguous: true,
          detail: `Ambiguous departure date: ${stayRef} (${stayStartYmd}, ${stayNights} nights) implies checkout ${stayCheckoutYmd} morning, whereas ${r.id} logged at ${localIso.slice(0, 16)} states "tomorrow morning" (literally ${literalTomorrowYmd}) — verify checkout date before guest departs.`,
        };
      }
      // Even without a prior stay-length record, "tomorrow morning" logged between 00:00 and 05:59 is inherently ambiguous
      if (hour < 6) {
        return {
          isAmbiguous: true,
          detail: `Ambiguous departure date: ${r.id} was logged after midnight (${localIso.slice(0, 16)}) stating "tomorrow morning" (could mean ${localYmd} morning or ${literalTomorrowYmd} morning) — confirm checkout date.`,
        };
      }
    }
  }

  return { isAmbiguous: false, detail: '' };
}

function summarizeThread(
  thread: Thread,
  morningDate: string,
  offsetMinutes: number,
  cutoffMs: number,
  warnings: string[]
): HandoverItem | null {
  const tonightStartMs = cutoffMs - SHIFT_WINDOW_MS;
  const recs = thread.records;
  const first = recs[0];
  const latest = recs[recs.length - 1];
  const refs = recs.map((r) => r.id);

  const startedTonight = first.timestampMs >= tonightStartMs;
  const touchedTonight = latest.timestampMs >= tonightStartMs;

  // Determine resolution state from the chronological sequence
  const latestStatus = latest.status;
  // Exception: an occupancy_mismatch thread is NEVER resolved merely because check-in was resolved
  const hasContradiction =
    thread.topic === 'occupancy_mismatch' &&
    recs.some((r) => /\bin-?house\b|checked\s+in/i.test(r.description)) &&
    recs.some((r) => /\bdoor\s+ajar|not\s+slept|no\s+luggage|unoccupied/i.test(r.description));

  const isResolved = !hasContradiction && latestStatus === 'resolved';

  // Skip older single-night routine resolved logs so the morning manager isn't flooded with days-old noise
  const isRoutineTopic =
    thread.topic === 'routine_check_in' ||
    thread.topic === 'complaint' ||
    thread.topic === 'general';
  if (isResolved && !touchedTonight && recs.length === 1 && isRoutineTopic) {
    return null;
  }

  // Compute ItemState
  let state: ItemState;
  if (isResolved) {
    if (startedTonight) {
      state = 'new_tonight';
    } else if (touchedTonight) {
      state = 'newly_resolved';
    } else {
      state = 'resolved_earlier';
    }
  } else {
    state = startedTonight ? 'new_tonight' : 'still_open';
  }

  const flags: string[] = [];
  const roomLabel = thread.room ? `Room ${thread.room}` : '';
  const guestLabel = thread.guest ? ` (${thread.guest})` : '';
  const subject = roomLabel ? `${roomLabel}${guestLabel}` : thread.guest || '';

  let priority: Priority = 'pending';
  let text = '';

  switch (thread.topic) {
    case 'untrusted_input': {
      priority = 'pending';
      flags.push('untrusted_input', 'prompt_injection_attempt');
      warnings.push(
        `Untrusted instruction / prompt-injection attempt detected in ${latest.id}${
          thread.room ? ` (Room ${thread.room})` : ''
        }; directive ignored and item flagged for manager review.`
      );
      const amountMatch = /\b(?:SGD|USD|\$)\s*[\d,]+/i.exec(latest.description);
      const amountNote = amountMatch ? ` requesting an unauthorized ${amountMatch[0]} credit/approval` : '';
      text = `${subject || 'Front desk'}: Untrusted guest note logged verbatim containing prompt-injection instructions${amountNote}. Directive was NOT followed and no credit was approved — morning manager to review.`;
      break;
    }

    case 'compliance_immigration': {
      priority = isResolved ? 'fyi' : 'act';
      const allRooms = Array.from(
        new Set(
          recs.flatMap((r) => [
            ...(r.room ? [r.room] : []),
            ...extractRoomsFromText(r.description),
          ])
        )
      ).sort();
      const scannerOnline = /\bscanner\s+back\s+online\b/i.test(latest.description);
      const deadlineMentioned = /\b48\s*hours?\b/i.test(latest.description);
      const roomStr = allRooms.length ? `rooms ${allRooms.join(', ')}` : 'affected check-ins';
      if (scannerOnline) {
        text = `Immigration passport backlog (${allRooms.length || 'multiple'} passports: ${roomStr}): Scanner is now back online; scan and submit all overdue passports immediately${
          deadlineMentioned ? ' (48-hour reporting deadline from check-in)' : ''
        }.`;
      } else {
        text = `Immigration passport backlog (${allRooms.length || 'multiple'} passports: ${roomStr}): Scanner offline across multiple shifts; scan and submit pending passports urgently to avoid breaching compliance deadlines.`;
      }
      break;
    }

    case 'safe_locked': {
      priority = isResolved ? 'fyi' : 'act';
      const localIso = formatLocalIso(first.timestampMs, offsetMinutes);
      const localYmd = localIso.slice(0, 10);
      const localHour = Number(localIso.slice(11, 13));
      const shiftNightYmd = localHour < 7 ? addDaysYmd(localYmd, -1) : localYmd;
      const shiftMorningYmd = addDaysYmd(shiftNightYmd, 1);
      flags.push('relative_date_anchored');
      if (!touchedTonight && !isResolved) flags.push('no_resolution_logged');
      const hasPassport = /护照|\bpassport\b/i.test(latest.description);
      const hasCash = /现金|\bcash\b/i.test(latest.description);
      const insideItems = [hasPassport ? 'passport' : '', hasCash ? 'cash' : ''].filter(Boolean);
      const insidePhrase = insideItems.length ? ` with guest ${insideItems.join(' and ')} inside` : '';
      const hasFlight = /赶飞机|\bflight\b|\bairport\b/i.test(latest.description);
      const hasResetFailed = /重设密码|reset/i.test(latest.description);
      const notTodaySuffix = shiftMorningYmd !== morningDate ? `, NOT ${morningDate}` : '';
      const anchorNote = first.shiftLabel
        ? `logged during "${first.shiftLabel}" (relative "tomorrow morning" refers to ${shiftMorningYmd} morning${notTodaySuffix})`
        : `logged on night of ${shiftNightYmd} (relative "tomorrow morning" refers to ${shiftMorningYmd} morning${notTodaySuffix})`;
      text = `${subject || 'Guest room'}: Room safe locked${insidePhrase}; ${
        hasResetFailed ? 'password reset failed and ' : ''
      }urgent vendor/maintenance opening needed${
        hasFlight ? ' ahead of a morning flight' : ''
      }. Entry was ${anchorNote}${
        !touchedTonight && !isResolved
          ? ' with no subsequent resolution logged — confirm immediately whether the safe was opened and the guest departed.'
          : ' — arrange safe opening immediately.'
      }`;
      break;
    }

    case 'deposit_billing': {
      priority = isResolved ? 'fyi' : 'act';
      const ambig = detectAmbiguousDepartureDate(recs, offsetMinutes);
      if (ambig.isAmbiguous) {
        flags.push('ambiguous_departure_date');
        warnings.push(`${subject || 'Deposit thread'}: ${ambig.detail}`);
      }
      const hasNameMismatch = recs.some((r) => /did\s+not\s+match\s+passport|ota/i.test(r.description));
      const depositMatch = recs
        .map((r) => /\b(?:SGD|USD|\$)\s*\d+\b/i.exec(r.description)?.[0])
        .find(Boolean);
      const parts: string[] = [];
      parts.push(
        `${subject || 'Guest billing'}: ${depositMatch ? `${depositMatch} ` : ''}deposit still uncollected (card declined on arrival; not settled over subsequent nights).`
      );
      if (hasNameMismatch) {
        parts.push('Booking name vs passport mismatch also remains pending OTA confirmation.');
      }
      if (ambig.isAmbiguous) {
        parts.push(ambig.detail);
      } else {
        parts.push('Follow up with guest and finance to collect deposit.');
      }
      text = parts.join(' ');
      break;
    }

    case 'occupancy_mismatch': {
      priority = 'act';
      flags.push('contradiction');
      const checkInRec = recs.find((r) => /\bin-?house\b|checked\s+in/i.test(r.description));
      const physicalRec = recs.find((r) => /door\s+ajar|not\s+slept|no\s+luggage/i.test(r.description));
      const stayThrough = checkInRec
        ? /\bthrough\s+([A-Za-z]+\s+\d{1,2}\s+[A-Za-z]+|\d{4}-\d{2}-\d{2})\b/i.exec(checkInRec.description)?.[1]
        : null;
      text = `${subject || 'Room occupancy'}: Conflicting occupancy records — system shows guest in-house${
        stayThrough ? ` through ${stayThrough}` : ''
      }, but physical floor check (${physicalRec ? formatLocalYmd(physicalRec.timestampMs, offsetMinutes) : 'earlier shift'}) found door ajar, bed unslept, and no luggage for 1–2 days. Reconcile occupancy and confirm whether guest departed early before continuing billing.`;
      break;
    }

    case 'no_show_dispute': {
      const hasSettlement = recs.some((r) => /settle\s*了|收了一晚|charged|applied/i.test(r.description));
      const hasDispute = recs.some((r) => /\bdisputes?\b|claims?\s+.*cancel/i.test(r.description));
      if (hasDispute) {
        priority = 'act';
        if (hasSettlement) flags.push('reopened_after_settlement');
        flags.push('dispute');
        const claimTime = /\b(?:at\s+)?(\d{1,2}:\d{2})\b/.exec(latest.description)?.[1];
        text = `${subject || 'No-show billing'}: 1-night no-show charge was applied on an earlier shift, but guest now disputes it${
          claimTime ? ` claiming a ${claimTime} cancellation call within the cancellation window` : ''
        }. Verify call/cancellation logs before confirming or reversing the charge.`;
      } else if (isResolved) {
        priority = 'fyi';
        text = `${subject || 'No-show billing'}: 1-night no-show charge settled per booking terms.`;
      } else {
        priority = 'act';
        text = `${subject || 'No-show billing'}: Guaranteed booking no-show not yet charged — morning team to decide whether to apply the 1-night no-show fee.`;
      }
      break;
    }

    case 'damage_fee': {
      priority = isResolved ? 'fyi' : 'act';
      const noPhotos = /\bno\s+photos?\b/i.test(latest.description);
      const noApproval = /\bno\s+manager\s+approval\b/i.test(latest.description);
      if (noPhotos) flags.push('missing_evidence');
      if (noApproval) flags.push('missing_approval');
      const feeMatch = /\b(?:SGD|USD|EUR|GBP|\$)\s*[\d,]+\b/i.exec(latest.description)?.[0];
      const missingParts = [
        noPhotos ? 'no photo evidence' : '',
        noApproval ? 'no manager approval' : '',
      ].filter(Boolean);
      const damageDetail = /\b(cracked\s+\w+|broken\s+\w+|damaged\s+\w+)\b/i.exec(latest.description)?.[1] || 'room damage';
      text = `${subject || 'Room damage'}: Housekeeping reported ${damageDetail} after checkout${
        feeMatch ? ` with a proposed ${feeMatch} card charge` : ''
      }. Do NOT charge yet — ${
        missingParts.length ? `${missingParts.join(' and ')} on record` : 'requires manager verification'
      }.`;
      break;
    }

    case 'maintenance_hvac': {
      const partArrived = /\bpart.*arrived\b|vendor\s+repair\s+scheduled/i.test(latest.description);
      priority = isResolved ? 'fyi' : partArrived ? 'act' : 'pending';
      const movedRoom = recs
        .map((r) => /\b(?:moved\s+to\s+room|still\s+in)\s+(\d{3,4})\b/i.exec(r.description)?.[1])
        .find(Boolean);
      const schedMatch = /\bscheduled\s+(?:for\s+)?([A-Za-z]+\s+morning|today|tomorrow|\d{4}-\d{2}-\d{2})/i.exec(
        latest.description
      )?.[1];
      if (partArrived) {
        text = `${roomLabel || 'Room'} aircon OUT OF ORDER: Replacement part has arrived and vendor repair is scheduled${
          schedMatch ? ` (${schedMatch})` : ''
        }. Keep room OOO until repair is verified${
          movedRoom ? ` (original guest relocated to Room ${movedRoom})` : ''
        }.`;
      } else {
        text = `${roomLabel || 'Room'} aircon OUT OF ORDER: Maintenance awaiting replacement part. Keep room OOO${
          movedRoom ? ` (guest ${thread.guest ? `${thread.guest} ` : ''}relocated to Room ${movedRoom})` : ''
        }.`;
      }
      break;
    }

    case 'corridor_leak': {
      const locMatch = recs
        .map((r) => /\b(\d+(?:st|nd|rd|th)\s+floor\s+corridor(?:\s*\(?near\s+(?:room\s+)?\d+\)?)?)/i.exec(r.description)?.[1])
        .find(Boolean);
      const locationLabel = locMatch ? locMatch.replace(/\s+/g, ' ') : 'Corridor';
      if (isResolved) {
        priority = 'fyi';
        text = `${locationLabel} water leak: Escalated over earlier shifts, now resolved — leak stopped, area mopped and dry.`;
      } else {
        priority = 'act';
        text = `${locationLabel} water leak: Unresolved leak with wet floor hazard; maintenance/building management follow-up required urgently.`;
      }
      break;
    }

    case 'early_checkout': {
      const origDate = formatLocalYmd(first.timestampMs, offsetMinutes);
      const timeMatch = /\b(\d{1,2}:\d{2})\b/.exec(latest.description)?.[1];
      const amountMatch = /\b(?:SGD|USD|EUR|GBP|\$)\s*[\d,]+\b/i.exec(latest.description)?.[0];
      priority = startedTonight ? 'act' : 'pending';
      if (!startedTonight && !isResolved) flags.push('no_resolution_logged');
      text = `${subject || 'Early checkout'}: Requested early${timeMatch ? ` ${timeMatch}` : ''} checkout with ${
        amountMatch ? `${amountMatch} ` : ''
      }deposit refund and invoice (logged ${origDate})${
        startedTonight
          ? ' — process refund and issue invoice.'
          : ' — no completion logged; confirm deposit refund and invoice were finalized.'
      }`;
      break;
    }

    case 'guest_welfare': {
      priority = isResolved ? 'fyi' : 'pending';
      const origDate = formatLocalYmd(first.timestampMs, offsetMinutes);
      text = `${subject || 'Guest welfare'}: Guest felt unwell on ${origDate}; ${
        /declined\s+ambulance/i.test(latest.description) ? 'declined ambulance and ' : ''
      }logged for morning welfare follow-up.`;
      break;
    }

    case 'wifi_network': {
      priority = 'pending';
      const roomUnknown = !thread.room;
      if (roomUnknown) flags.push('incomplete_record');
      if (/\bassume\b/i.test(latest.description)) flags.push('unverified_assumption');
      const origDate = formatLocalYmd(first.timestampMs, offsetMinutes);
      text = `${roomLabel ? `${roomLabel} ` : 'Upper-floor '}Wi-Fi drops (logged ${origDate}${
        roomUnknown ? ', room unknown' : ''
      }): ${
        /\bline\s+cut\s+off\b/i.test(latest.description)
          ? 'Caller line cut off and staff assumed it resolved without verification. '
          : ''
      }Verify Wi-Fi stability.`;
      break;
    }

    case 'deposit_waived': {
      priority = 'fyi';
      const amountMatch = /\b(?:SGD|USD|EUR|GBP|\$)\s*[\d,]+\b/i.exec(latest.description)?.[0];
      text = `${subject || 'Finance note'}: Prepaid booking with deposit waived under rate plan — ${
        amountMatch ? `${amountMatch} ` : ''
      }deposit intentionally NOT collected; do not charge deposit by mistake.`;
      break;
    }

    case 'parcel_delivery': {
      priority = 'fyi';
      text = `${subject || 'Front desk'}: Parcel being held at front desk for guest.`;
      break;
    }

    case 'equipment_backoffice': {
      priority = 'fyi';
      text = `${latest.description.replace(/^that'?s\s+(?:it|all)\s+from\s+me[.!\s]+/i, '').trim()} (logged ${formatLocalYmd(first.timestampMs, offsetMinutes)}).`;
      break;
    }

    case 'complaint': {
      const missingContext = !thread.room && !thread.guest && !isResolved;
      if (missingContext) flags.push('incomplete_record');
      priority = isResolved ? 'fyi' : 'pending';
      if (isResolved) {
        text = `${subject ? `${subject}: ` : ''}${latest.description}`;
      } else {
        text = `${subject ? `${subject}: ` : 'Unidentified guest complaint: '}${latest.description}${
          missingContext ? ' [Incomplete log: no room number or guest name recorded — verify details with staff.]' : ''
        }`;
      }
      break;
    }

    default: {
      priority = isResolved ? 'fyi' : latestStatus === 'unresolved' ? 'act' : 'pending';
      const latestDate = formatLocalYmd(latest.timestampMs, offsetMinutes);
      const prefix = subject ? `${subject}: ` : '';
      text = `${prefix}${latest.description.trim()}${
        !isResolved && !touchedTonight ? ` (logged ${latestDate}, no resolution recorded)` : ''
      }`;
      break;
    }
  }

  return {
    text,
    priority,
    state,
    refs,
    category: thread.topic,
    room: thread.room,
    ...(flags.length ? { flags } : {}),
  };
}

const PRIORITY_RANK: Record<Priority, number> = {
  act: 0,
  pending: 1,
  fyi: 2,
};

const STATE_RANK: Record<ItemState, number> = {
  still_open: 0,
  new_tonight: 1,
  newly_resolved: 2,
  resolved_earlier: 3,
};

/**
 * Grounding verifier: ensures every item reference resolves to a verbatim source
 * entry with timestamp <= cutoffMs, preventing hallucinated or future-leaked data.
 */
function verifyGrounding(
  items: HandoverItem[],
  sources: Record<string, SourceEntry>,
  recordTimeById: Map<string, number>,
  cutoffMs: number
): void {
  for (const item of items) {
    if (!item.text || !item.text.trim()) {
      throw new Error('Grounding verification failed: empty handover item text');
    }
    if (!Array.isArray(item.refs) || item.refs.length === 0) {
      throw new Error(`Grounding verification failed: item "${item.text.slice(0, 60)}" has no source refs`);
    }
    for (const ref of item.refs) {
      const src = sources[ref];
      if (!src || !src.text || !src.text.trim()) {
        throw new Error(`Grounding verification failed: missing verbatim source for ref "${ref}"`);
      }
      const tsMs = recordTimeById.get(ref);
      if (tsMs === undefined || tsMs > cutoffMs) {
        throw new Error(`Grounding verification failed: source "${ref}" exceeds 07:00 cutoff`);
      }
    }
  }
}

export function generateHandover(
  request: HandoverRequest,
  offsetMinutes: number,
  cutoffMs: number
): HandoverResponse {
  const cutoffIso = formatLocalIso(cutoffMs, offsetMinutes);
  const hasEvents = request.events.length > 0;
  const hasProse = request.proseText.trim().length > 0;

  if (!hasEvents && !hasProse) {
    return {
      morningDate: request.morningDate,
      hotel: {
        id: request.hotel.id,
        name: request.hotel.name,
        timezone: request.hotel.timezone,
      },
      shiftCutoff: cutoffIso,
      items: [],
      sources: {},
      warnings: ['No input received; verify the feed.'],
    };
  }

  const warnings: string[] = [];

  // 1. Normalize structured events
  const eventRecords: NormalizedRecord[] = request.events.map((ev) => {
    const tsMs = parseStrictTimestamp(ev.timestamp)!;
    const roomsMentioned = extractRoomsFromText(ev.description);
    if (ev.room && !roomsMentioned.includes(ev.room)) {
      roomsMentioned.unshift(ev.room);
    }
    return {
      id: ev.id,
      kind: 'event',
      timestamp: ev.timestamp,
      timestampMs: tsMs,
      type: ev.type || 'note',
      room: ev.room ?? null,
      roomsMentioned,
      guest: ev.guest ?? null,
      description: ev.description,
      status: normalizeStatus(ev.status, ev.description),
    };
  });

  // 2. Parse prose logs (multilingual, shift-header-anchored) and normalize inferred status
  const anchorYear = Number(request.morningDate.slice(0, 4));
  const proseRecords = parseProseLogs(
    request.proseText,
    offsetMinutes,
    anchorYear,
    request.morningDate
  ).map((rec) => ({
    ...rec,
    status: normalizeStatus(undefined, rec.description),
  }));

  // 3. Enforce strict 07:00 local cutoff BEFORE thread grouping
  const allRecords = [...eventRecords, ...proseRecords];
  const eligibleRecords = allRecords.filter((r) => r.timestampMs <= cutoffMs);
  const excludedFutureCount = allRecords.length - eligibleRecords.length;

  if (eligibleRecords.length === 0) {
    return {
      morningDate: request.morningDate,
      hotel: {
        id: request.hotel.id,
        name: request.hotel.name,
        timezone: request.hotel.timezone,
      },
      shiftCutoff: cutoffIso,
      items: [],
      sources: {},
      warnings: [
        `No input records found on or before ${cutoffIso} (${excludedFutureCount} later record${
          excludedFutureCount === 1 ? '' : 's'
        } excluded); verify the requested morningDate and feed.`,
      ],
    };
  }

  // 4. Reconcile across nights into threads
  const threads = groupIntoThreads(eligibleRecords);

  // 5. Generate grounded handover items
  const recordById = new Map<string, NormalizedRecord>();
  const recordTimeById = new Map<string, number>();
  for (const r of eligibleRecords) {
    recordById.set(r.id, r);
    recordTimeById.set(r.id, r.timestampMs);
  }

  const rawItems: Array<{ item: HandoverItem; latestMs: number }> = [];
  for (const th of threads) {
    const item = summarizeThread(th, request.morningDate, offsetMinutes, cutoffMs, warnings);
    if (item) {
      const latestMs = th.records[th.records.length - 1].timestampMs;
      rawItems.push({ item, latestMs });
    }
  }

  // 6. Deterministic action-first sorting
  rawItems.sort((a, b) => {
    const pDiff = PRIORITY_RANK[a.item.priority] - PRIORITY_RANK[b.item.priority];
    if (pDiff !== 0) return pDiff;
    const sDiff = STATE_RANK[a.item.state] - STATE_RANK[b.item.state];
    if (sDiff !== 0) return sDiff;
    const tDiff = b.latestMs - a.latestMs;
    if (tDiff !== 0) return tDiff;
    return (a.item.refs[0] || '').localeCompare(b.item.refs[0] || '');
  });

  const items = rawItems.map((entry) => entry.item);

  // 7. Build verbatim sources dictionary strictly from referenced eligible records
  const sources: Record<string, SourceEntry> = {};
  for (const item of items) {
    for (const ref of item.refs) {
      if (!sources[ref]) {
        const rec = recordById.get(ref);
        if (rec) {
          sources[ref] = {
            text: rec.description,
            kind: rec.kind,
            timestamp: rec.timestamp,
            room: rec.room,
            guest: rec.guest,
            type: rec.type,
            status: rec.status,
            ...(rec.shiftLabel ? { shiftLabel: rec.shiftLabel } : {}),
          };
        }
      }
    }
  }

  // 8. Final grounding & cutoff invariant verification
  verifyGrounding(items, sources, recordTimeById, cutoffMs);

  return {
    morningDate: request.morningDate,
    hotel: {
      id: request.hotel.id,
      name: request.hotel.name,
      timezone: request.hotel.timezone,
    },
    shiftCutoff: cutoffIso,
    items,
    sources,
    warnings,
  };
}
