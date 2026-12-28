import { createPacketEligibility, getConfirmedPacketProfile, getParentPracticePacketCompletion as get } from '../../js/parent-packet-completion.js';
import { describe, it, expect, vi } from 'vitest';
import {
  resolvePracticePacketSessionIdForEvent,
  resolvePracticePacketContextForEvent,
  getScopedPracticePacketRow,
  buildPracticePacketCompletionPayload
} from '../../js/parent-dashboard-packets.js';

describe('parent dashboard packet session resolver', () => {
  it('returns event practiceSessionId when present', () => {
    const result = resolvePracticePacketSessionIdForEvent(
      { practiceSessionId: 'session-direct', id: 'event-1' },
      [{ sessionId: 'session-other', eventId: 'event-1' }]
    );
    expect(result).toBe('session-direct');
  });

  it('resolves direct eventId match against session eventId', () => {
    const result = resolvePracticePacketSessionIdForEvent(
      { id: 'event-2' },
      [{ sessionId: 'session-2', eventId: 'event-2' }]
    );
    expect(result).toBe('session-2');
  });

  it('resolves recurring session by nearest date when eventId uses __ suffix', () => {
    const eventDate = new Date('2026-03-11T18:00:00Z');
    const result = resolvePracticePacketSessionIdForEvent(
      { id: 'master-event', date: eventDate },
      [
        { sessionId: 'session-a', eventId: 'master-event__2026-03-04', date: new Date('2026-03-04T18:00:00Z') },
        { sessionId: 'session-b', eventId: 'master-event__2026-03-11', date: new Date('2026-03-11T18:00:00Z') },
        { sessionId: 'session-c', eventId: 'master-event__2026-03-18', date: new Date('2026-03-18T18:00:00Z') }
      ]
    );
    expect(result).toBe('session-b');
  });

  it('returns null when no matching session exists', () => {
    const result = resolvePracticePacketSessionIdForEvent(
      { id: 'missing-event', date: new Date('2026-03-11T18:00:00Z') },
      [{ sessionId: 'session-x', eventId: 'different-event' }]
    );
    expect(result).toBeNull();
  });

  it('resolves packet context by same-team same-day fallback when event linkage is missing', () => {
    const result = resolvePracticePacketContextForEvent(
      {
        id: 'calendar-uid-no-link',
        teamId: 'team-1',
        title: 'Practice',
        date: new Date('2026-03-11T18:05:00Z')
      },
      [
        {
          sessionId: 'session-t1-a',
          teamId: 'team-1',
          eventId: 'different-event',
          title: 'Practice',
          date: new Date('2026-03-11T18:00:00Z'),
          homePacket: { blocks: [{ title: 'Ball Mastery' }] }
        },
        {
          sessionId: 'session-t1-b',
          teamId: 'team-1',
          eventId: 'different-event-2',
          title: 'Practice',
          date: new Date('2026-03-11T20:00:00Z'),
          homePacket: { blocks: [{ title: 'Passing' }] }
        }
      ]
    );
    expect(result.sessionId).toBe('session-t1-a');
    expect(result.homePacket?.blocks?.[0]?.title).toBe('Ball Mastery');
  });

  it('never falls back to another team session', () => {
    const result = resolvePracticePacketContextForEvent(
      {
        id: 'calendar-uid-no-link',
        teamId: 'team-1',
        title: 'Practice',
        date: new Date('2026-03-11T18:05:00Z')
      },
      [
        {
          sessionId: 'session-other-team',
          teamId: 'team-2',
          eventId: 'different-event',
          title: 'Practice',
          date: new Date('2026-03-11T18:00:00Z'),
          homePacket: { blocks: [{ title: 'Wrong Team Packet' }] }
        }
      ]
    );
    expect(result.sessionId).toBeNull();
    expect(result.homePacket).toBeNull();
  });
});

describe('parent dashboard packet row scoping', () => {
  const baseRow = {
    sessionId: 'session-1',
    children: [
      { id: 'p1', name: 'Ava' },
      { id: 'p2', name: 'Ben' }
    ],
    childNames: ['Ava', 'Ben'],
    completions: []
  };

  it('keeps both children visible with all players selected', () => {
    const result = getScopedPracticePacketRow(baseRow, '');

    expect(result.visibleChildren.map((child) => child.name)).toEqual(['Ava', 'Ben']);
    expect(result.visibleChildNames).toEqual(['Ava', 'Ben']);
    expect(result.completedCount).toBe(0);
    expect(result.visibleChildren).toHaveLength(2);
  });

  it('scopes names buttons and denominator to the selected child', () => {
    const result = getScopedPracticePacketRow(baseRow, 'p1');

    expect(result.visibleChildren.map((child) => child.name)).toEqual(['Ava']);
    expect(result.visibleChildNames).toEqual(['Ava']);
    expect(result.completedCount).toBe(0);
    expect(result.visibleChildren).toHaveLength(1);
  });

  it('marks only the completed child when one child finishes the packet', () => {
    const result = getScopedPracticePacketRow({
      ...baseRow,
      completions: [
        { childId: 'p1', status: 'completed' }
      ]
    }, '');

    expect(result.completedCount).toBe(1);
    expect(result.completionChildIds.has('p1')).toBe(true);
    expect(result.completionChildIds.has('p2')).toBe(false);
  });
});

describe('parent dashboard packet completion payloads', () => {
  it('builds a child-specific completion write payload', () => {
    expect(buildPracticePacketCompletionPayload({
      currentUserId: 'parent-1',
      currentUser: {
        displayName: 'Pat Parent',
        email: 'pat@example.com'
      },
      childId: 'p1',
      childName: 'Ava'
    })).toEqual({
      parentUserId: 'parent-1',
      parentName: 'Pat Parent',
      childId: 'p1',
      childName: 'Ava'
    });
  });
});

const sdk = vi.hoisted(() => ({ auth: { currentUser: { uid: 'p' } }, read: vi.fn() }));
vi.mock('../../js/firebase.js?v=4433198', () => ({ auth: sdk.auth, db: {}, doc: (_, ...parts) => parts.join('/') }));
vi.mock('../../js/vendor/firebase-firestore.js', () => ({ getDocFromServer: sdk.read }));

describe('parent packet server confirmation', () => {
  const read = () => get('t', 's', 'p', 'c');
  const data = { parentUserId: 'p', childId: 'c', status: 'completed' };
  const snapshot = { id: 'p__c', metadata: { fromCache: false, hasPendingWrites: false },
    exists: () => true, data: () => ({ ...data, id: 'ignored' }) };

  it('returns only exact server data or explicit absence', async () => {
    sdk.read.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, exists: () => false });
    await expect(read()).resolves.toEqual({ ...data, id: 'p__c' });
    expect(sdk.read).toHaveBeenCalledWith('teams/t/practiceSessions/s/packetCompletions/p__c');
    await expect(read()).resolves.toBeNull();
  });

  it('refuses invalid scopes before dispatch', async () => {
    sdk.read.mockClear();
    for (const bad of [null, 7, '', ' c', ' ', '.', '..', 'a/b']) {
      await expect(get('t', 's', 'p', bad)).rejects.toThrow();
    }
    await expect(get('t', 's', 'other', 'c')).rejects.toThrow();
    expect(sdk.read).not.toHaveBeenCalled();
  });

  it('rejects unconfirmed, mismatched and stale responses', async () => {
    for (const patch of [{ id: 'wrong' }, { exists: () => undefined }, { metadata: { fromCache: true } },
      { metadata: { hasPendingWrites: true } }, ...[{ status: 'pending' }, { childId: 'x' }, { parentUserId: 'q' }]
        .map(override => ({ data: () => ({ ...data, ...override }) }))]) {
      sdk.read.mockResolvedValueOnce({ ...snapshot, ...patch });
      await expect(read()).rejects.toThrow();
    }
    sdk.read.mockImplementationOnce(() => { sdk.auth.currentUser = { uid: 'p' }; return snapshot; });
    await expect(read()).rejects.toThrow();
  });
});

describe('Dashboard packet eligibility', () => {
  const link = (teamId, playerId) => ({ teamId, playerId });

  it('intersects exact team and child pairs for the lifetime of one roster', () => {
    const eligibility = createPacketEligibility([link('a', 'one'), link('a', 'two'), link('b', 'two')]);
    expect(eligibility.restrictTo([link('a', 'one'), link('b', 'two'), link('c', 'one')])).toBe(true);
    expect(eligibility.has('a', 'one')).toBe(true);
    expect(eligibility.has('a', 'two')).toBe(false);
    expect(eligibility.has('b', 'two')).toBe(true);
    expect(eligibility.has('c', 'one')).toBe(false);
    expect(eligibility.restrictTo([link('a', 'one'), link('a', 'two'), link('b', 'two')])).toBe(false);
    expect(eligibility.has('a', 'two')).toBe(false);
  });

  it('uses only confirmed profile snapshots for the current account', async () => {
    const data = { parentOf: [link('a', 'one')] };
    const snapshot = { id: 'p', metadata: { fromCache: false, hasPendingWrites: false },
      exists: () => true, data: () => data };
    sdk.read.mockResolvedValueOnce(snapshot);
    await expect(getConfirmedPacketProfile('p')).resolves.toEqual(data);
    expect(sdk.read).toHaveBeenLastCalledWith('users/p');
    for (const metadata of [{ fromCache: true, hasPendingWrites: false }, { fromCache: false, hasPendingWrites: true }]) {
      sdk.read.mockResolvedValueOnce({ ...snapshot, metadata });
      await expect(getConfirmedPacketProfile('p')).rejects.toThrow('Unconfirmed packet account');
    }
  });
});
