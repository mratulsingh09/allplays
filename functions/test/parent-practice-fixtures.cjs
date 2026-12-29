'use strict';

const { Timestamp } = require('firebase-admin/firestore');

function makePracticeData() {
  return {
    id: 'private-stored-session',
    teamId: 'private-stored-team',
    eventId: 'series__2024-02-29',
    title: ' Passing practice ',
    date: Timestamp.fromMillis(1709249400000),
    end: '2024-02-29T18:30:00-06:00',
    location: ' Gym ',
    status: ' draft ',
    aiContext: 'private-root',
    homePacketGenerated: true,
    homePacketContent: {
      recipients: ['private-packet'],
      totalMinutes: '08',
      blocks: [{
        type: 'drill', drillTitle: 'Passing', title: 'Pairs',
        description: '  Pass and move  ', duration: '06', id: 'private-block'
      }]
    },
    attendance: {
      checkIns: { 'private-attendance': true },
      checkedInCount: 2,
      rosterSize: '07 seats',
      presentCount: 99,
      players: [
        { playerId: 'private-row', status: 'late', note: 'private-note' },
        { status: 'present' },
        { status: 'absent' },
        {}
      ]
    }
  };
}

function makePracticeSnapshot(data = makePracticeData(), { id = 'session-a', teamId = 'team-a' } = {}) {
  return { id, ref: { parent: { parent: { id: teamId } } }, exists: true, data: () => data };
}

module.exports = { makePracticeData, makePracticeSnapshot };
