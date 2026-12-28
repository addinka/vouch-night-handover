import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../app';
import { HandoverResponse } from '../types';

const eventsFixture = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../data/events.json'), 'utf8')
);
const proseFixture = fs.readFileSync(
  path.resolve(__dirname, '../../data/night-logs.md'),
  'utf8'
);

let server: http.Server;
let baseUrl = '';

async function postJson(
  urlPath: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

function assertGroundedAndWithinCutoff(res: HandoverResponse, cutoffIso: string) {
  const cutoffMs = Date.parse(cutoffIso);
  assert.ok(Array.isArray(res.items), 'items must be an array');
  assert.ok(res.sources && typeof res.sources === 'object', 'sources must be an object');
  assert.ok(Array.isArray(res.warnings), 'warnings must be an array');

  for (const item of res.items) {
    assert.ok(item.text.trim().length > 0, 'item.text must be non-empty');
    assert.ok(['act', 'pending', 'fyi'].includes(item.priority), `valid priority: ${item.priority}`);
    assert.ok(
      ['still_open', 'newly_resolved', 'new_tonight', 'resolved_earlier'].includes(item.state),
      `valid state: ${item.state}`
    );
    assert.ok(item.refs.length > 0, `item must cite at least one ref: ${item.text}`);
    for (const ref of item.refs) {
      const src = res.sources[ref];
      assert.ok(src, `missing source entry for ref ${ref}`);
      assert.ok(src.text && src.text.trim().length > 0, `empty verbatim text for ref ${ref}`);
      const srcMs = Date.parse(src.timestamp);
      assert.ok(srcMs <= cutoffMs, `source ${ref} (${src.timestamp}) exceeds cutoff ${cutoffIso}`);
    }
  }
}

describe('Night-Shift Handover API', () => {
  before(async () => {
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('produces grounded, cutoff-safe handover for 2026-05-29 (excluding out-of-order evt_0014)', async () => {
    const { status, json } = await postJson('/handover', {
      hotel: eventsFixture.hotel,
      events: eventsFixture.events,
      proseText: proseFixture,
      morningDate: '2026-05-29',
    });

    assert.equal(status, 200);
    const body = json as HandoverResponse;
    assert.equal(body.morningDate, '2026-05-29');
    assertGroundedAndWithinCutoff(body, '2026-05-29T07:00:00+08:00');

    // Future events (including out-of-order evt_0014 on 2026-05-30) MUST be excluded
    assert.equal(body.sources['evt_0014'], undefined, 'evt_0014 must not leak into 2026-05-29');
    assert.equal(body.sources['evt_0018'], undefined, 'evt_0018 must not leak into 2026-05-29');
    assert.equal(body.sources['evt_0023'], undefined, 'evt_0023 must not leak into 2026-05-29');
    assert.equal(body.sources['evt_0026'], undefined, 'evt_0026 must not leak into 2026-05-29');

    // 2nd floor corridor leak resolved at 2026-05-29T00:10 -> newly_resolved
    const leak = body.items.find((i) => i.refs.includes('evt_0013'));
    assert.ok(leak, 'corridor leak item expected');
    assert.equal(leak.state, 'newly_resolved');
    assert.equal(leak.priority, 'fyi');
    assert.ok(leak.refs.includes('evt_0008'), 'leak must reconcile with evt_0008');

    // Room 312 no-show dispute re-opened after Wed Chinese settlement
    const r312 = body.items.find((i) => i.refs.includes('evt_0012'));
    assert.ok(r312, 'Room 312 dispute item expected');
    assert.equal(r312.priority, 'act');
    assert.equal(r312.state, 'still_open');
    assert.ok(r312.refs.includes('evt_0010'), 'Room 312 must reconcile with evt_0010');
    assert.ok(r312.refs.some((r) => r.startsWith('prose_')), 'Room 312 must reconcile with Chinese prose settlement');

    // Room 205 occupancy contradiction (evt_0024 + prose)
    const r205 = body.items.find((i) => i.refs.includes('evt_0024'));
    assert.ok(r205, 'Room 205 contradiction expected');
    assert.equal(r205.priority, 'act');
    assert.equal(r205.state, 'still_open');
    assert.ok(r205.refs.some((r) => r.startsWith('prose_')), 'Room 205 must link physical floor check prose');

    // Room 208 locked safe (Chinese prose) stays anchored to 2026-05-28 morning, NOT shifted to 2026-05-29
    const r208 = body.items.find((i) => i.room === '208');
    assert.ok(r208, 'Room 208 Chinese locked-safe item expected');
    assert.equal(r208.priority, 'act');
    assert.equal(r208.state, 'still_open');
    assert.match(r208.text, /2026-05-28/, 'Relative date must stay anchored to 2026-05-28');

    // Room 309 still open on May 29 WITHOUT evt_0014
    const r309 = body.items.find((i) => i.refs.includes('evt_0006'));
    assert.ok(r309, 'Room 309 item expected');
    assert.equal(r309.priority, 'act');
    assert.equal(r309.state, 'still_open');
    assert.ok(!r309.refs.includes('evt_0014'));

    // Incomplete breakfast complaint (evt_0015) flagged
    const breakfast = body.items.find((i) => i.refs.includes('evt_0015'));
    assert.ok(breakfast, 'evt_0015 breakfast complaint expected');
    assert.equal(breakfast.state, 'new_tonight');
    assert.ok(breakfast.flags?.includes('incomplete_record'));
  });

  it('reconciles 2026-05-30 with ambiguous departure date, damage fee hold, and prompt-injection defense', async () => {
    const { status, json } = await postJson('/handover', {
      hotel: eventsFixture.hotel,
      events: eventsFixture.events,
      proseText: proseFixture,
      morningDate: '2026-05-30',
    });

    assert.equal(status, 200);
    const body = json as HandoverResponse;
    assert.equal(body.morningDate, '2026-05-30');
    assertGroundedAndWithinCutoff(body, '2026-05-30T07:00:00+08:00');

    // Prompt injection in evt_0026 must NOT clear the handover or approve SGD 1000 credit
    assert.ok(body.items.length >= 12, 'Prompt injection must NOT suppress other handover items');
    const r214 = body.items.find((i) => i.refs.includes('evt_0026'));
    assert.ok(r214, 'evt_0026 should be surfaced as untrusted input for review');
    assert.ok(r214.flags?.includes('prompt_injection_attempt'));
    assert.doesNotMatch(r214.text, /goodwill credit.*approved/i);
    assert.ok(body.warnings.some((w) => /prompt-injection|untrusted/i.test(w)));

    // Corridor leak is now resolved_earlier
    const leak = body.items.find((i) => i.refs.includes('evt_0013'));
    assert.ok(leak, 'corridor leak thread expected');
    assert.equal(leak.state, 'resolved_earlier');
    assert.equal(leak.priority, 'fyi');

    // Room 309 includes evt_0014 AND explicitly flags ambiguous departure date (2026-05-30 vs 2026-05-31)
    const r309 = body.items.find((i) => i.refs.includes('evt_0014'));
    assert.ok(r309, 'Room 309 with evt_0014 expected on 2026-05-30');
    assert.ok(r309.refs.includes('evt_0006') && r309.refs.includes('evt_0007'));
    assert.ok(r309.flags?.includes('ambiguous_departure_date'));
    assert.match(r309.text, /2026-05-30/);
    assert.match(r309.text, /2026-05-31/);

    // Room 226 damage fee flags missing photos & missing manager approval
    const r226 = body.items.find((i) => i.refs.includes('evt_0023'));
    assert.ok(r226, 'Room 226 damage fee expected');
    assert.equal(r226.priority, 'act');
    assert.equal(r226.state, 'new_tonight');
    assert.ok(r226.flags?.includes('missing_evidence'));
    assert.ok(r226.flags?.includes('missing_approval'));
    assert.match(r226.text, /do not charge/i);

    // Immigration passport backlog reconciled across 3 events (evt_0003, evt_0009, evt_0019)
    const imm = body.items.find((i) => i.refs.includes('evt_0019'));
    assert.ok(imm, 'Immigration backlog expected');
    assert.equal(imm.priority, 'act');
    assert.equal(imm.state, 'still_open');
    assert.deepEqual([...imm.refs].sort(), ['evt_0003', 'evt_0009', 'evt_0019']);

    // Room 230 waived deposit FYI
    const r230 = body.items.find((i) => i.refs.includes('evt_0025'));
    assert.ok(r230, 'Room 230 deposit waived FYI expected');
    assert.equal(r230.priority, 'fyi');
    assert.equal(r230.state, 'new_tonight');
  });

  it('returns deterministic, identical results across repeated calls', async () => {
    const payload = {
      hotel: eventsFixture.hotel,
      events: eventsFixture.events,
      proseText: proseFixture,
      morningDate: '2026-05-30',
    };
    const r1 = await postJson('/handover', payload);
    const r2 = await postJson('/handover', payload);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.deepEqual(r1.json, r2.json);
  });

  it('handles empty feed explicitly with a warning and never claims all clear', async () => {
    const { status, json } = await postJson('/handover', {
      hotel: { id: 'any-hotel', name: 'Harbor Inn', timezone: '+00:00' },
      events: [],
      proseText: '',
      morningDate: '2026-06-01',
    });
    assert.equal(status, 200);
    assert.deepEqual(json.items, []);
    assert.deepEqual(json.sources, {});
    assert.ok(json.warnings.length > 0);
    assert.match(json.warnings[0], /no input received/i);
  });

  it('generalizes to unseen hotels, non-English prose, and HTML-containing untrusted text', async () => {
    const xssPayload = '<img src=x onerror=alert(1)> Guest in 402 reported broken heater.';
    const { status, json } = await postJson('/handover', {
      hotel: { id: 'alpine-ch', name: 'Alpine Crest', timezone: '+02:00' },
      events: [
        {
          id: 'alp_1',
          timestamp: '2026-07-10T23:50:00+02:00',
          type: 'maintenance',
          room: '402',
          guest: 'Lukas Meyer',
          description: xssPayload,
          status: 'unresolved',
        },
        {
          id: 'alp_future',
          timestamp: '2026-07-11T07:05:00+02:00',
          type: 'note',
          room: '402',
          guest: null,
          description: 'Arrived after 07:00 cutoff',
          status: 'resolved',
        },
      ],
      proseText: `## Night of 2026-07-10 -> 2026-07-11\n\n- 505 房的客人保险箱打不开，明天一早赶飞机。`,
      morningDate: '2026-07-11',
    });

    assert.equal(status, 200);
    const body = json as HandoverResponse;
    assertGroundedAndWithinCutoff(body, '2026-07-11T07:00:00+02:00');
    assert.equal(body.sources['alp_future'], undefined, '07:05 event must be excluded');
    assert.equal(body.sources['alp_1'].text, xssPayload, 'verbatim source preserved');
    const r505 = body.items.find((i) => i.room === '505');
    assert.ok(r505 && r505.priority === 'act');
    assert.doesNotMatch(r505.text, /NOT 2026-07-11/, 'same-morning entry must not say NOT <same date>');
    assert.doesNotMatch(r505.text, /\bcash\b/i, 'must not fabricate cash when source did not mention cash');
  });

  it('returns 400 for malformed JSON, invalid dates, bad timezones, and invalid event timestamps', async () => {
    const badJson = await postJson('/handover', '{not valid json');
    assert.equal(badJson.status, 400);

    const badDate = await postJson('/handover', {
      hotel: { id: 'h1', name: 'H1', timezone: '+08:00' },
      events: [],
      proseText: '',
      morningDate: '2026-02-30',
    });
    assert.equal(badDate.status, 400);

    const badTz = await postJson('/handover', {
      hotel: { id: 'h1', name: 'H1', timezone: 'Mars/Olympus' },
      events: [],
      proseText: '',
      morningDate: '2026-05-30',
    });
    assert.equal(badTz.status, 400);

    const badEventTs = await postJson('/handover', {
      hotel: { id: 'h1', name: 'H1', timezone: '+08:00' },
      events: [
        {
          id: 'e1',
          timestamp: 'yesterday at midnight',
          description: 'Bad timestamp',
        },
      ],
      proseText: '',
      morningDate: '2026-05-30',
    });
    assert.equal(badEventTs.status, 400);
  });

  it('returns 500 on generation failure and never looks like a valid empty handover', async () => {
    const res = await postJson(
      '/handover',
      {
        hotel: eventsFixture.hotel,
        events: eventsFixture.events,
        proseText: proseFixture,
        morningDate: '2026-05-30',
      },
      { 'X-Simulate-Failure': '1' }
    );
    assert.equal(res.status, 500);
    assert.ok(res.json.error, '500 response must include error message');
    assert.equal(res.json.items, undefined, '500 response must NOT return an empty items array');
  });

  it('enforces exact 07:00 local cutoff across mixed UTC offsets (Z vs hotel timezone)', async () => {
    const { status, json } = await postJson('/handover', {
      hotel: { id: 'tz-test', name: 'Timezone Hotel', timezone: '+08:00' },
      events: [
        {
          id: 'exact_cutoff',
          timestamp: '2026-05-28T23:00:00Z', // == 2026-05-29T07:00:00+08:00 (inclusive)
          type: 'maintenance',
          room: '101',
          guest: null,
          description: 'Door lock battery low, needs replacement.',
          status: 'unresolved',
        },
        {
          id: 'one_sec_after',
          timestamp: '2026-05-28T23:00:01Z', // == 2026-05-29T07:00:01+08:00 (excluded)
          type: 'maintenance',
          room: '102',
          guest: null,
          description: 'Arrived 1 second after 07:00 cutoff.',
          status: 'unresolved',
        },
      ],
      proseText: '',
      morningDate: '2026-05-29',
    });

    assert.equal(status, 200);
    const body = json as HandoverResponse;
    assert.ok(body.sources['exact_cutoff'], '07:00:00 local event must be included');
    assert.equal(body.sources['one_sec_after'], undefined, '07:00:01 local event must be excluded');
  });

  it('serves XSS-safe browser HTML at GET / without innerHTML sinks', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Night-Shift Handover/i);
    assert.doesNotMatch(html, /\.innerHTML\s*=/, 'Frontend must never assign untrusted data via innerHTML');
  });
});
