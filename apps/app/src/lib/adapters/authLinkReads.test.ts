import { describe, expect, it, vi } from 'vitest';

vi.mock('@legacy/firebase.js', () => ({
  db: {},
  doc: vi.fn(),
  collectionGroup: vi.fn(),
  where: vi.fn(),
  query: vi.fn(),
  getDoc: vi.fn(),
  getDocs: vi.fn()
}));
import { getDoc, getDocs } from '@legacy/firebase.js';
import { readMyParentMembershipRequests, readUserProfile } from './authLinkReads';

describe('parent link read provenance', () => {
  it.each([
    [{ fromCache: true, hasPendingWrites: false }, false],
    [{ fromCache: false, hasPendingWrites: true }, false],
    [{ fromCache: false, hasPendingWrites: false }, true],
    [undefined, false]
  ])('only confirms empty snapshots backed by the server (%j)', async (metadata, serverConfirmed) => {
    getDoc.mockResolvedValue({ metadata, exists: () => false });
    getDocs.mockResolvedValue({ metadata, docs: [] });

    await expect(readUserProfile('parent')).resolves.toEqual({ value: null, serverConfirmed });
    await expect(readMyParentMembershipRequests('parent')).resolves.toEqual({ value: [], serverConfirmed });
  });

  it('keeps cached data and the legacy request ordering', async () => {
    const metadata = { fromCache: true, hasPendingWrites: false };
    const profile = { parentOf: [{ teamId: 'team', playerId: 'player' }] };
    getDoc.mockResolvedValue({ metadata, exists: () => true, data: () => profile });
    getDocs.mockResolvedValue({
      metadata,
      docs: [
        { id: 'earlier', data: () => ({ createdAt: 1 }) },
        { id: 'later', data: () => ({ createdAt: 2 }) }
      ]
    });

    await expect(readUserProfile('parent')).resolves.toEqual({ value: profile, serverConfirmed: false });
    await expect(readMyParentMembershipRequests('parent')).resolves.toEqual({
      serverConfirmed: false,
      value: [
        { id: 'later', createdAt: 2 },
        { id: 'earlier', createdAt: 1 }
      ]
    });
  });
});
