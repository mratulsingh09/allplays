// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GameReportSectionContent } from './GameReportSectionContent';
import { loadGameReportPlays, loadGameReportSections } from '../../lib/gameReportService';
import { getTeamScorePair } from '@legacy/season-record.js';

const db = vi.hoisted(() => ({
  getGame: vi.fn(),
  getTeam: async () => ({}),
  getPlayers: async () => [],
  getConfigs: async () => [],
  getTeamStatsForGame: async () => ({}),
  getGameEvents: async () => [{ id: 'opening', text: 'Opening play', timestamp: 1000 }]
}));

vi.mock('@legacy/db.js', () => db);
vi.mock('@legacy/firebase.js', () => ({
  db: {},
  functions: {},
  httpsCallable: vi.fn(),
  collection: vi.fn(),
  getDocs: async () => ({ forEach: () => undefined })
}));
vi.mock('../../lib/diamondScorebookService', () => ({}));
vi.mock('../../lib/diamondManagerStatsService', () => ({}));
vi.mock('../../lib/liveGameAnnouncer', () => ({ useLiveGameAnnouncer: () => ({ supported: false }) }));
afterEach(cleanup);

const require = createRequire(import.meta.url);
const { createFinalGameCorrection } = require('../../../../../functions/final-game-correction.cjs');
const gameHtml = readFileSync(require.resolve('../../../../../game.html'), 'utf8');
const legacyBody = gameHtml.match(/function resolveGameReportScoreView\(game = \{\}\) \{([\s\S]*?)\n {8}\}/)?.[1];
if (!legacyBody) throw new Error('Missing legacy report score view');
const legacyScoreView = new Function('game', 'getTeamScorePair', legacyBody);

it.each([
  ['venue', 1],
  ['venue', 2],
  ['team-opponent', 1],
  ['team-opponent', 2]
])('shows both committed %s report scores after correcting from side %i', async (orientation, side) => {
  const venue = orientation === 'venue';
  const records = new Map<string, Record<string, unknown>>();
  for (const n of [1, 2]) {
    const other = 3 - n;
    records.set(`teams/t${n}`, { ownerId: 'manager' });
    records.set(`teams/t${n}/games/g${n}`, {
      status: 'completed',
      scoreOrientation: n === 1 ? orientation : 'team-opponent',
      isHome: n === 2,
      homeScore: n === 1 && !venue ? 42 : 38,
      awayScore: n === 1 && !venue ? 38 : 42,
      teamScore: n === 1 ? 42 : 38,
      opponentScore: n === 1 ? 38 : 42,
      sharedScheduleId: 'opaque-id',
      sharedScheduleSourceTeamId: n === 1 ? null : 't1',
      sharedScheduleOpponentTeamId: `t${other}`,
      sharedScheduleOpponentGameId: `g${other}`,
      opponentTeamId: `t${other}`
    });
  }
  const correction = createFinalGameCorrection({
    enabled: true,
    getSigningKey: () => 'test-key',
    HttpsError: Error,
    getAuth: () => ({ getUser: async () => ({ uid: 'manager' }) }),
    assertSensitiveEmailVerified: async () => undefined,
    firestore: {
      doc: (path: string) => path,
      async runTransaction(run: (tx: unknown) => Promise<unknown>) {
        const updates = new Map<string, object>();
        const result = await run({
          get: (path: string) => ({ exists: records.has(path), data: () => records.get(path), updateTime: { seconds: 1, nanoseconds: 0 } }),
          update: (path: string, patch: object) => updates.set(path, patch)
        });
        for (const [path, patch] of updates) records.set(path, { ...records.get(path), ...patch });
        return result;
      }
    }
  });

  db.getGame.mockImplementation(async (teamId, gameId) => records.get(`teams/${teamId}/games/${gameId}`));
  const context = { auth: { uid: 'manager', token: { firebase: { sign_in_provider: 'password' } } } };
  const target = { teamId: `t${side}`, gameId: `g${side}` };
  const draft = await correction.begin(target, context);
  const field = side === 1 ? draft.teamScoreField : draft.opponentScoreField;
  await correction.save({ ...target, revision: draft.revision, patch: { [field]: 43 } }, context);
  for (const [n, teamScore, opponentScore] of [
    [1, 43, 38],
    [2, 38, 43]
  ]) {
    const raw = await db.getGame(`t${n}`, `g${n}`);
    expect(legacyScoreView(raw, getTeamScorePair)).toMatchObject({ teamScore, opponentScore });
    const report = await loadGameReportSections(`t${n}`, `g${n}`);
    const refresh = await loadGameReportPlays(`t${n}`, `g${n}`);
    expect(report.game).toMatchObject({ teamScore, opponentScore });
    expect(refresh.game).toMatchObject({ teamScore, opponentScore });
    expect(refresh.plays).toEqual(report.plays);
    expect(refresh.plays.map((play) => play.id)).toEqual(['opening']);
    const { unmount } = render(<GameReportSectionContent report={report} activeSection="summary" />);
    expect(screen.getByText(`${teamScore}-${opponentScore}`)).toBeTruthy();
    unmount();
  }
});
