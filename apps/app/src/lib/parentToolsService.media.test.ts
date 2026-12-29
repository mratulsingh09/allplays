import { describe, expect, it, vi } from 'vitest';
import { loadTeamMediaForApp } from './parentToolsService';

const readPage = vi.hoisted(() => vi.fn());
vi.mock('./parentFeeRecipientsService', () => ({}));
vi.mock('./homeService', () => ({}));
vi.mock('./parentCertificatesService', () => ({}));
vi.mock('./profileService', () => ({ hydrateParentAccessUser: async () => null }));
vi.mock('./adapters/legacyParentTools', () => ({
  getTeam: () => ({ name: 'Bears' }),
  canManageTeamMedia: () => false,
  canContributeTeamMedia: () => true,
  canAccessTeamChat: () => false,
  canReadTeamMediaAlbum: () => true,
  getTeamMediaFolders: () => [{ id: 'album', visibility: 'team' }],
  getTeamMediaItemsPage: readPage,
  sortByMediaOrder: (items: unknown[]) => items,
  getTeamMediaItemUrl: (item: { url?: string }) => item.url,
  isSafeTeamMediaUrl: () => true
}));

describe('team media completeness', () => {
  it('distinguishes empty from failed, partial and unresolved album reads', async () => {
    readPage.mockResolvedValueOnce({ items: [], hasMore: false })
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ items: [], hasMore: true })
      .mockResolvedValueOnce({ items: [{ id: 'unresolved', type: 'photo' }], hasMore: false });
    for (const complete of [true, false, false, false]) {
      const { folders } = await loadTeamMediaForApp(null, 'team');
      expect(folders[0]).toMatchObject({ items: [], itemsComplete: complete });
    }
  });
});
