// Match the app's looksLikeVenueLocation/getScheduleMapHref in scheduleLogic.ts.
// Free text is valid on the schedule, but not every label is useful for directions.
export function mapLink(location) {
    const normalized = String(location || '').trim();
    if (!normalized || /^tbd\b/i.test(normalized)) return null;
    const hasStreetPrefix = /^\d+[a-z]?\s+\p{L}/iu.test(normalized);
    const hasVenueWord = /\b(gym|gymnasium|fields?|fieldhouse|courts?|park|center|centre|school|stadium|arena|complex|dome|rink|pool|track|diamond|pavilion|hall|club|sportsplex|turf)\b(?!['’])/i.test(normalized);
    if (!hasStreetPrefix && !hasVenueWord) return null;

    const url = new URL('https://www.google.com/maps/search/');
    url.searchParams.set('api', '1');
    url.searchParams.set('query', normalized);
    return url.toString();
}
