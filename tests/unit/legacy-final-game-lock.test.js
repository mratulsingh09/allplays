import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const page = readFileSync('game.html', 'utf8');
describe('read-only classic game report', () => {
    it('has no player or team editor controls, write dispatch or private editor hydration', () => {
        for (const retired of [
            'edit-stats-btn', 'edit-team-stats-btn', 'stats-save-next-btn', 'stats-save-prev-btn',
            'stats-dnp-toggle', 'setCompletedGamePlayerStats', 'setCompletedGameTeamStats',
            'startClassicPlayerEditor'
        ]) expect(page).not.toContain(retired);
    });
});

import { getReportTerminalStatus, parseFinalReportScore, publicReportTerminalStatus } from '../../js/final-game-lock.js';
import { getGameReplayLifecycle } from '../../js/game-replay-video.js';

describe('Final report display evidence', () => {
    it.each([
        [{ status: ' FINAL ', liveStatus: 'live' }, 'Final'],
        [{ status: 'live', liveStatus: ' Completed ' }, 'Final'],
        [{ status: false, liveStatus: 'Final' }, 'Final'],
        [{ status: 'scheduled', liveStatus: 'Final' }, 'Final'],
        [{ status: 'Final', isCancelled: true }, 'Cancelled'],
        [{ status: 'Final', liveStatus: ' CANCELED ' }, 'Cancelled'],
        [{ status: 'cancelled', isDeleted: true }, 'Deleted'],
        [{ status: 'deleted', liveStatus: 'Final' }, 'Deleted'],
        [{ type: 'practice', status: 'Final' }, ''],
        [{ status: 'live', date: new Date(0), homeScore: 21 }, ''],
        [{ status: ['Final'], publicReportTerminalStatus: 'completed', isPublicProjection: true }, '']
    ])('classifies %j as %s', (game, result) => {
        expect(getReportTerminalStatus(game)).toBe(result);
    });

    it('keeps display-only completion separate from strict replay evidence', () => {
        const projected = { status: 'invalid', liveStatus: 'invalid', [publicReportTerminalStatus]: 'completed' };
        expect(getReportTerminalStatus(projected)).toBe('Final');
        expect(getGameReplayLifecycle(projected).isCompleted).toBe(false);
        expect(getGameReplayLifecycle({ status: 'completed', liveStatus: 'scheduled' }).isCompleted).toBe(true);
    });

    it.each([[0, 0], [' 0 ', 0], ['12.5', 12.5], [null, null], [undefined, null], ['', null], [' ', null],
        [[], null], [true, null], ['0x10', null], ['1e2', null], [Infinity, null], [-2, null]])(
        'validates a stored score %j without inventing a default', (raw, expected) => {
            expect(parseFinalReportScore(raw)).toBe(expected);
        }
    );
});
