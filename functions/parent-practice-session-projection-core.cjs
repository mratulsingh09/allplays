'use strict';

const { Timestamp } = require('firebase-admin/firestore');

function isPlainMap(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return !Array.isArray(value) && (prototype === Object.prototype || prototype === null);
}

function own(map, key) {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function nonblank(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function label(value, fallback) {
  return nonblank(value) ? value.trim() : fallback;
}

function decodePracticeDate(value) {
  let date;
  if (value instanceof Timestamp) {
    // The Admin SDK floors sub-millisecond nanos. Use this for display, not paging.
    date = new Date(value.toMillis());
  } else if (value instanceof Date) {
    date = value;
  } else if ((typeof value === 'string' && value.length > 0) ||
             (Number.isFinite(value) && value !== 0)) {
    // Match Classic parsing in the UTC Functions runtime.
    date = new Date(value);
  } else {
    return null;
  }
  const year = date.getUTCFullYear();
  return year >= 1 && year <= 9999 ? date.toISOString() : null;
}

function packetMinutes(value) {
  if (typeof value === 'string' && value.length > 0 && !/[^0-9]/.test(value)) {
    value = Number(value);
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function projectHomePacket(data) {
  if (own(data, 'homePacketGenerated') !== true) return null;
  const content = own(data, 'homePacketContent');
  if (!isPlainMap(content)) return null;
  const rawBlocks = own(content, 'blocks');
  if (!Array.isArray(rawBlocks)) return null;

  const blocks = [];
  let durationSum = 0;
  for (const rawBlock of rawBlocks) {
    if (!isPlainMap(rawBlock)) continue;
    const duration = packetMinutes(own(rawBlock, 'duration'));
    if (duration !== null && duration > Number.MAX_SAFE_INTEGER - durationSum) continue;
    const block = {};
    for (const key of ['type', 'drillTitle', 'title', 'description']) {
      const value = own(rawBlock, key);
      if (nonblank(value)) block[key] = value;
    }
    if (duration !== null) {
      block.duration = duration;
      durationSum += duration;
    }
    if (Object.keys(block).length > 0) blocks.push(block);
  }

  if (blocks.length === 0) return null;
  return { blocks, totalMinutes: packetMinutes(own(content, 'totalMinutes')) || durationSum };
}

function projectAttendance(attendance) {
  if (!isPlainMap(attendance)) return null;
  const players = own(attendance, 'players');
  if (!Array.isArray(players)) return null;

  let recordedCount = 0;
  let presentCount = 0;
  let lateCount = 0;
  let absentCount = 0;
  let legacyVisible = Boolean(own(attendance, 'editedAt'));
  for (const player of players) {
    if (!isPlainMap(player)) continue;
    recordedCount++;
    const status = own(player, 'status');
    if (status === 'present' || status === 'late') presentCount++;
    if (status === 'late') lateCount++;
    if (status === 'absent') absentCount++;
    if ((status && status !== 'present') || nonblank(own(player, 'note'))) legacyVisible = true;
  }
  if (recordedCount === 0) return null;

  // Classic's visibility and denominator are based on rows, not React's roster.
  legacyVisible ||= (own(attendance, 'checkedInCount') ?? recordedCount) !== recordedCount;
  const rawRoster = own(attendance, 'rosterSize');
  const parsedRoster = typeof rawRoster === 'string' || typeof rawRoster === 'number'
    ? Number.parseInt(rawRoster, 10)
    : 0;
  const rosterSize = Math.max(recordedCount, Number.isSafeInteger(parsedRoster) ? parsedRoster : 0);
  return { hasRecordedAttendance: true, legacyVisible, recordedCount, rosterSize, presentCount, lateCount, absentCount };
}

// For an existing teams/{teamId}/practiceSessions/{id} document.
function projectParentPracticeSession(snapshot) {
  const raw = snapshot.data();
  const data = isPlainMap(raw) ? raw : {};
  const eventId = own(data, 'eventId');
  const homePacketContent = projectHomePacket(data);
  return {
    id: snapshot.id,
    teamId: snapshot.ref.parent.parent.id,
    eventId: typeof eventId === 'string' ? eventId : null,
    title: label(own(data, 'title'), 'Practice'),
    date: decodePracticeDate(own(data, 'date')),
    endDate: decodePracticeDate(own(data, 'endDate') ?? own(data, 'end')),
    location: label(own(data, 'location'), ''),
    status: label(own(data, 'status'), 'draft'),
    homePacketGenerated: homePacketContent !== null,
    homePacketContent,
    attendance: projectAttendance(own(data, 'attendance'))
  };
}

module.exports = { decodePracticeDate, projectParentPracticeSession };
