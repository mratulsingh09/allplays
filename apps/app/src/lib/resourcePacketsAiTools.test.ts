import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from './types';
import { buildResourcePacketAiTools } from './resourcePacketsAiTools';

const mocks = vi.hoisted(() => ({
  loadResourcePacketStaff: vi.fn(),
  resourcePacketCommand: vi.fn()
}));

vi.mock('./resourcePacketsService', () => ({
  loadResourcePacketFamily: vi.fn(),
  loadResourcePacketStaff: mocks.loadResourcePacketStaff,
  resourcePacketCommand: mocks.resourcePacketCommand,
  resourcePacketsAvailable: vi.fn(() => true)
}));

const user: AuthUser = {
  uid: 'coach-1',
  email: 'coach@example.com',
  displayName: 'Coach',
  roles: ['coach']
};

const historicalItem = {
  resourceId: 'resource-1',
  resourceVersion: 1,
  title: 'Balance drill',
  teachingPoint: 'Stay balanced.',
  url: 'https://example.com/balance-v1'
};

const currentResource = {
  resourceId: 'resource-1',
  version: 2,
  title: 'Balance drill',
  teachingPoint: 'Stay balanced.',
  url: 'https://example.com/balance-v2'
};

describe('resource packet AI tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadResourcePacketStaff.mockResolvedValue({
      cursors: { resources: null, assignments: null, tasks: null, players: null, practices: null, deliveries: null },
      resources: [currentResource],
      assignments: [
        {
          assignmentId: 'packet-1',
          revision: 4,
          publishedVersion: 1,
          title: 'Home footwork',
          notes: 'Five minutes each day.',
          items: [historicalItem],
          playerIds: ['player-1'],
          practiceId: null,
          dueAt: null,
          timeZone: 'UTC'
        }
      ],
      tasks: [],
      players: [{ id: 'player-1', name: 'Player One' }],
      practices: [],
      deliveries: []
    });
  });

  it('requires fresh preparation after an incomplete audience becomes complete', async () => {
    const prepare = buildResourcePacketAiTools().find((tool) => tool.name === 'prepare_resource_packet')?.prepare;
    if (!prepare) throw new Error('Expected the preparation tool.');
    const args = { teamId: 'team-1', action: 'publish', assignmentId: 'packet-1', notify: true };
    const draft = { assignmentId: 'packet-1', revision: 4, title: 'Home footwork', items: [historicalItem], dueAt: null };
    const first = { id: 'player-1', name: 'Player One' };
    const second = { id: 'player-2', name: 'Player Two' };
    mocks.loadResourcePacketStaff.mockResolvedValueOnce({
      resources: [], assignments: [{ ...draft, playerIds: [first.id], audienceIncomplete: true }], players: [first], cursors: {}
    }).mockResolvedValueOnce({
      resources: [], assignments: [{ ...draft, playerIds: [first.id, second.id] }], players: [first, second], cursors: {}
    });
    await expect(prepare(user, args)).rejects.toThrow('The selected audience changed');
    expect(mocks.resourcePacketCommand).not.toHaveBeenCalled();
    const fresh = await prepare(user, args);
    expect(fresh.previewSummary.players).toEqual([first, second]);
    expect(fresh.args).toMatchObject({ expectedRevision: 4, notify: true });
    expect(mocks.resourcePacketCommand).not.toHaveBeenCalled();
  });

  it('pins and previews historical or explicitly selected current media', async () => {
    const tool = buildResourcePacketAiTools().find((candidate) => candidate.name === 'prepare_resource_packet');
    if (!tool || !('prepare' in tool)) throw new Error('Expected the preparation tool.');
    const prepare = tool.prepare;
    if (!prepare) throw new Error('Expected the preparation tool.');
    const baseArgs = {
      teamId: 'team-1',
      action: 'saveDraft',
      assignmentId: 'packet-1',
      title: 'Home footwork',
      resourceIds: ['resource-1'],
      playerIds: ['player-1']
    };

    const explicitlyHistorical = await prepare(user, { ...baseArgs, resourceVersions: [1] });
    expect(explicitlyHistorical.args).toEqual(expect.objectContaining({ resourceVersions: [1] }));
    expect(explicitlyHistorical.previewSummary).toEqual(expect.objectContaining({ items: [historicalItem], resourceVersions: [1] }));

    const unchanged = await prepare(user, baseArgs);
    expect(unchanged.args).toEqual(expect.objectContaining({ resourceVersions: [1] }));

    const explicitlyCurrent = await prepare(user, { ...baseArgs, resourceVersions: [2] });
    expect(explicitlyCurrent.args).toEqual(expect.objectContaining({ resourceVersions: [2] }));
    expect(explicitlyCurrent.previewSummary).toEqual(
      expect.objectContaining({
        items: [{ ...currentResource, resourceVersion: 2 }],
        resourceVersions: [2]
      })
    );
  });
});
