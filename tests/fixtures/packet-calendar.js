export const first = '20260301T013000Z';
export const second = '20260302T013000Z';
export const chicago = ';TZID=America/Chicago';

export function calendar(...lines) {
    return ['BEGIN:VCALENDAR', ...lines, 'END:VCALENDAR'].join('\r\n');
}

export function event(...fields) {
    return ['BEGIN:VEVENT', ...fields, 'END:VEVENT'].join('\r\n');
}

export function single(uid = 'a', ...extra) {
    return event('UID:' + uid, 'SUMMARY:Training', 'DTSTART:' + first, ...extra);
}

export function series(count, uid = 'a', ...extra) {
    return single(uid, 'RRULE:FREQ=DAILY;COUNT=' + count, ...extra);
}

export function override(anchor, ...extra) {
    return event('UID:a', 'RECURRENCE-ID:' + anchor, ...extra);
}
