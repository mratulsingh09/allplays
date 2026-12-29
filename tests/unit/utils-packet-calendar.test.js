import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parsePacketCalendar } from '../../js/packet-calendar.js';
import { parseICS } from '../../js/utils.js';
import { first, second, chicago, calendar, event, single, series, override } from '../fixtures/packet-calendar.js';

const parse = (text, check = () => {}) => parsePacketCalendar(text, check);
const iso = '2026-03-01T01:30:00.000Z';
const key = 'a__' + iso;
const keys = text => parse(text).map(row => row.id);
const starts = text => parse(text).map(row => row.dtstart.toISOString());
const plain = { id: 'a', uid: 'a', summary: 'Training', dtstart: new Date(iso), dtend: null,
    recurrenceId: null, anchorZone: null, startZone: 'UTC', isCancelled: false };

let logs;
beforeEach(() => {
    logs = ['error', 'warn', 'log', 'info', 'debug'].map(name => vi.spyOn(console, name).mockImplementation(() => {}));
});
afterEach(() => {
    vi.restoreAllMocks();
});
function reject(text, check) {
    let error;
    try { parse(text, check); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Invalid packet calendar');
    expect(error).not.toHaveProperty('cause');
    expect(Object.keys(error)).toEqual([]);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
}

it('returns only typed fields, preserving folds, text, identity and master order', () => {
    const metadata = ['VERSION:2.0', 'PRODID:Test'];
    const moved = override(first, 'DTSTART' + chicago + ':20260304T093000', 'SUMMARY:Moved');
    const master = series(3, 'a', 'DTEND:20260301T023000Z', 'STATUS:TENTATIVE', 'EXDATE:20260303T013000Z');
    const other = event('uid:A', 'summary:Trai\r\n\tn:  \r\n  ing', 'dtstart;value=date-time:' + first,
        'DTSTAMP:' + first, 'DESCRIPTION:ignored', 'LOCATION:ignored');
    const text = calendar(...metadata, moved, other, master, override(second, 'DTEND:20260302T033000Z')) + '\r\n';
    const recurring = { ...plain, anchorZone: 'UTC' };
    expect(parse(text)).toStrictEqual([
        { ...plain, id: 'A', uid: 'A', summary: 'Train:   ing' },
        { ...recurring, id: key, recurrenceId: new Date(iso), summary: 'Moved', startZone: 'America/Chicago',
            dtstart: new Date('2026-03-04T15:30Z'), dtend: new Date('2026-03-04T16:30Z') },
        { ...recurring, id: 'a__2026-03-02T01:30:00.000Z', recurrenceId: new Date('2026-03-02T01:30Z'),
            dtstart: new Date('2026-03-02T01:30Z'), dtend: new Date('2026-03-02T03:30Z') }
    ]);
    expect(parse(calendar().toLowerCase().replaceAll('\r', '') + '\n')).toEqual([]);
    expect(parse(calendar(series(3, 'a', 'EXDATE:' + first + ',' + second, 'EXDATE:20260303T013000Z')))).toEqual([]);
    expect(keys(calendar(series(3), override(second)))).toEqual(parseICS(calendar(series(3))).map(row => row.id));
});

it('retains cancellations on either component', () => {
    for (const marker of ['STATUS:cancelled', 'SUMMARY:[Canceled]', 'SUMMARY:[Cancelled]']) {
        const cancelled = series(1).replace('SUMMARY:Training', marker.startsWith('STATUS') ? 'SUMMARY:Training\n' + marker : marker);
        expect(parse(calendar(cancelled, override(first, 'SUMMARY:New', 'STATUS:CONFIRMED')))[0].isCancelled).toBe(true);
        expect(parse(calendar(series(1), override(first, marker)))[0].isCancelled).toBe(true);
    }
});

it('compares UTC cutoffs by instant and validates source civil years', () => {
    const weekly = time => calendar(single('a', 'RRULE:freq=weekly;interval=2;byday=su;until=20260315T' + time + 'Z'));
    expect(keys(weekly('000000'))).toEqual([key]);
    expect(keys(weekly('013000'))).toEqual([key, 'a__2026-03-15T01:30:00.000Z']);
    const year = (y, n) => calendar(series(n).replace(first, y + '1231T010000Z'));
    expect(starts(year('0099', 2))).toEqual(['0099-12-31T01:00:00.000Z', '0100-01-01T01:00:00.000Z']);
    expect(starts(year('9999', 1))).toEqual(['9999-12-31T01:00:00.000Z']);
    reject(year('9999', 2));
    reject(calendar(series(1, 'a', 'DTEND:' + second), override(first, 'DTSTART:99991231T013000Z')));
    expect(parse(calendar(series(1), override(first, 'DTSTART:' + second, 'DTEND:20260302T023000Z')))[0])
        .toMatchObject({ id: key, dtstart: new Date('2026-03-02T01:30Z'), dtend: new Date('2026-03-02T02:30Z') });
});

it('steps in Chicago wall days; only count or exact equality saves a further comparison', () => {
    const local = (date, rule, ...extra) => calendar(event('UID:a', 'SUMMARY:Training',
        'DTSTART;VALUE=DATE-TIME' + chicago + ':' + date, 'RRULE:FREQ=DAILY;' + rule, ...extra));
    const midnight = local('00010101T000000', 'COUNT=1');
    expect(starts(midnight)).toEqual(['0001-01-01T05:50:36.000Z']);
    expect(parse(local('20260307T093000', 'COUNT=1', 'EXDATE' + chicago + ':20260307T093000'))).toEqual([]);
    const spring = local('20260307T093000', 'COUNT=2');
    expect(starts(spring)).toEqual(['2026-03-07T15:30:00.000Z', '2026-03-08T14:30:00.000Z']);
    expect(parse(spring)[1]).toMatchObject({ startZone: 'America/Chicago', anchorZone: 'America/Chicago' });
    expect(starts(local('20261031T093000', 'INTERVAL=2;COUNT=2'))).toEqual(['2026-10-31T14:30:00.000Z', '2026-11-02T15:30:00.000Z']);
    expect(starts(local('20260308T000000', 'COUNT=1'))).toEqual(['2026-03-08T06:00:00.000Z']);
    for (const [date, next, utc] of [['20261031T013000', '20261101T013000', '063000'], ['20260307T023000', '20260308T023000', '083000']]) {
        const day = date.slice(0, 8);
        const one = local(date, 'COUNT=1');
        expect(starts(one)).toEqual(['2026-' + day.slice(4, 6) + '-' + day.slice(6) + 'T' + utc.slice(0, 2) + ':30:00.000Z']);
        expect(keys(local(date, 'UNTIL=' + day + 'T' + utc + 'Z'))).toEqual(keys(one));
        reject(local(date, 'COUNT=2'));
        reject(local(date, 'UNTIL=' + day + 'T120000Z'));
        reject(local(date, 'COUNT=2', 'EXDATE' + chicago + ':' + next));
    }
});

it('rejects malformed framing, fields and times even after valid events', () => {
    const empty = calendar();
    for (const input of [null, undefined, [], {}, '', ' ' + empty, '\ufeff' + empty, '\t\n' + empty, empty + '\n\n',
        empty + '\r', empty.replace('\n', ''), empty + '\n' + empty, 'BEGIN:VCALENDAR', empty + '\nstray',
        calendar('VERSION:1'), calendar('PRODID: '), calendar('VERSION:2.0', 'version:2.0'), calendar(single(), 'PRODID:x'),
        calendar('BEGIN:VTODO', 'END:VTODO'), calendar('BEGIN:VEVENT'), calendar('END:VEVENT'), calendar(event(single()))]) reject(input);
    const start = 'DTSTART:' + first;
    for (const id of ['', ' ', ' a', 'a ', 'a\u0000b', 'a\ud800']) reject(calendar(single(id)));
    for (const field of ['UID:b', 'SUMMARY:x', start, 'DTEND:' + first, 'DTSTAMP:20260101', 'STATUS:CANCELED',
        'STATUS:CANCELLED\nSTATUS:TENTATIVE', 'LOCATION:\nLOCATION:', 'DESCRIPTION;X=1:a', 'DURATION:PT1H', 'X', '']) {
        reject(calendar(single('a', field)));
    }
    for (const fields of [[start, 'SUMMARY:x'], ['UID:b', start], ['UID:b', start, 'SUMMARY: '], ['UID:b', 'SUMMARY:x']]) {
        reject(calendar(single(), event(...fields)));
    }
    for (const field of ['DTSTAMP' + chicago + ':20260301T013000', 'RRULE:FREQ=DAILY;COUNT=1']) {
        reject(calendar(series(1, 'a', field)));
    }
    for (const zone of [chicago + chicago, ';TZID=America/New_York', ';TZID=Chicago']) {
        reject(calendar(single().replace(start, 'DTSTART' + zone + ':20260301T013000')));
    }
    for (const date of ['20260229T013000Z', '00000301T013000Z', '20260301T240000Z', '20260301T013060Z',
        '20260301', '20260301T013000', '20260301T013000-0600']) reject(calendar(single().replace(first, date)));
    for (const param of [';VALUE=DATE', ';VALUE=DATE-TIME;VALUE=DATE-TIME', ';TZID=UTC', chicago, ';X=Y']) {
        reject(calendar(single().replace('DTSTART', 'DTSTART' + param)));
    }
});

it('requires bounded rules and one-to-one exceptions on real slots', () => {
    for (const rule of ['FREQ=DAILY', 'COUNT=1', 'FREQ=MONTHLY;COUNT=1', 'FREQ=WEEKLY;COUNT=2;BYDAY=MO',
        ...['COUNT=1;BYDAY=SU', 'COUNT=1;COUNT=1', 'COUNT=0', 'COUNT=1x', 'COUNT=1;INTERVAL=0',
            'COUNT=2;INTERVAL=9007199254740991', 'COUNT=2;BYHOUR=1', 'COUNT=1;UNTIL=' + first,
            'UNTIL=20260301T000000Z', 'UNTIL=20260302T013000'].map(part => 'FREQ=DAILY;' + part)]) {
        reject(calendar(single('a', 'RRULE:' + rule)));
    }
    const ex = 'EXDATE:' + first;
    for (const parts of [[single(), single()], [single(), override(first)], [single('a', ex)], [override(first)],
        [series(1), override(first), override(first)], [series(1), override(second)], [series(1), single(key)],
        [single('b__' + key), series(1, 'b__a')], [series(1, 'a', ex), single(key)], [series(1, 'a', ex), override(first)], [series(1, 'a', ex, ex)],
        [series(1, 'a', ex + ',')], [series(1, 'a', 'EXDATE:' + second)], [series(1, 'a', 'EXDATE' + chicago + ':20260228T193000')],
        [series(1), event('UID:a', 'RECURRENCE-ID' + chicago + ':20260228T193000')],
        ...[ex, 'RRULE:FREQ=DAILY;COUNT=1', 'RECURRENCE-ID:' + first, 'SUMMARY: ', 'DTEND:' + first]
            .map(field => [series(1), override(first, field)])]) reject(calendar(...parts));
});

it('counts bytes, components, included slots, substitutions and emitted rows independently', () => {
    const padded = calendar(single('a', 'DESCRIPTION:é'));
    const full = padded.replace('é', 'é' + 'x'.repeat(2097152 - new TextEncoder().encode(padded).length));
    expect(keys(full)).toEqual(['a']);
    reject(full.replace('é', 'éx'));
    const singles = Array.from({ length: 5000 }, (_, i) => single('s' + i));
    expect(keys(calendar(...singles))).toEqual(singles.map((_, i) => 's' + i));
    reject(calendar(...singles, single()));
    const until = date => calendar(single('a', 'RRULE:FREQ=DAILY;UNTIL=' + date));
    expect(keys(until('20270302T012959Z'))).toEqual(keys(calendar(series(366))));
    expect(keys(calendar(series(366))).at(365)).toBe('a__2027-03-01T01:30:00.000Z');
    reject(until('20270302T013000Z'));
    reject(calendar(series(367)));
    const batch = Array.from({ length: 27 }, (_, i) => series(366, 'r' + i));
    const capped = (n, ...extra) => calendar(...batch, series(n, 'a', ...extra), override(second));
    const limit = keys(capped(118));
    expect(limit).toHaveLength(10000);
    expect(limit[9999]).toBe('a__2026-06-26T01:30:00.000Z');
    expect(keys(capped(118, 'EXDATE:' + first))).toHaveLength(9999);
    reject(capped(119, 'EXDATE:' + first));
    reject(capped(119));
    const output = n => calendar(...batch, series(118), ...singles.slice(0, n));
    const emitted = keys(output(2000));
    expect(emitted).toHaveLength(12000);
    expect(emitted.at(-1)).toBe('s1999');
    reject(output(2001));
});

it('checks synchronously through expansion and at return, isolating retries and Dates', () => {
    expect(() => parsePacketCalendar(calendar())).toThrow('Invalid packet calendar');
    reject(calendar(), async () => {});
    for (const text of [calendar(), calendar(single('b'), series(366))]) {
        const check = vi.fn();
        const rows = parse(text, check);
        const total = check.mock.calls.length;
        expect(check.mock.calls.every(args => !args.length)).toBe(true);
        if (rows.length) expect(total).toBeGreaterThan(366);
        for (const at of [1, Math.ceil(total / 2), total]) {
            let calls = 0;
            reject(text, () => { if (++calls === at) throw new Error('private'); });
            expect(calls).toBe(at);
            expect(parse(text)).toStrictEqual(rows);
        }
        rows[0]?.dtstart.setTime(0);
        if (rows.length) expect(parse(text)[0]).toStrictEqual({ ...plain, uid: 'b', id: 'b' });
    }
});
