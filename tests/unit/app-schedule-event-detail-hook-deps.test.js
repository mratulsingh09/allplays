import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('React app schedule event detail hook dependencies', () => {
    it('keeps event-driven editors and score autosave wired to current props', () => {
        const source = readFileSync(resolve('apps/app/src/pages/schedule/ScheduleGameHubSection.tsx'), 'utf8');

        expect(source).toContain('const formResetKey = buildGameFormResetKey(event);');
        expect(source).toContain('}, [formResetKey]);');
        expect(source).toContain('}, [columns, event.id, event.teamId, roster])');
        expect(source).toContain('const saveScore = useCallback(async');
        expect(source).toContain('const { date, status: gameStatus, liveStatus } = event;');
        expect(source).toContain('getLiveScoreBlockReason({ date, status: gameStatus, liveStatus })');
        expect(source).toContain('}, [auth.user, awayScore, date, event.id, event.teamId, gameStatus, homeScore, liveStatus, onLiveStatusUpdated, onScoreUpdated, savedAwayScore, savedHomeScore]);');
        expect(source).toContain('}, [auth.user, awayScore, dirty, homeScore, playerScoringId, saveScore, saving]);');
        expect(source).toContain('}, [childEvents, event]);');
        expect(source).toContain('}, [event.eventKey, eventFormationId, resetLineupBuilderState]);');
    });
});
