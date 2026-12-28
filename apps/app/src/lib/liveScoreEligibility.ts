type GameLifecycle = { status?: unknown; liveStatus?: unknown };

function isFinalStatus(value: unknown) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'completed' || normalized === 'final';
}

export function isFinalGame(game?: GameLifecycle | null) {
  return isFinalStatus(game?.status) || isFinalStatus(game?.liveStatus);
}

// Keep stale games from being marked live by a late score update (#2022).
const maxLiveScoreAgeMs = 72 * 60 * 60 * 1000;

export function getLiveScoreBlockReason(game: GameLifecycle & { date?: Date } | null | undefined, now = Date.now()) {
  if (isFinalGame(game)) return 'final';
  if (game?.date && now - game.date.getTime() > maxLiveScoreAgeMs) return 'stale';
  return null;
}

export class LiveScorePublishingClosedError extends Error {
  constructor(reason: 'final' | 'stale') {
    super(reason === 'final'
      ? 'Live play-by-play is unavailable after the game is final.'
      : 'Live play-by-play is unavailable for past games. Use Game Wrapup to set the final score.');
    this.name = 'LiveScorePublishingClosedError';
  }
}
