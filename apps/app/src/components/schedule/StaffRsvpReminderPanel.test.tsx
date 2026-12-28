// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendStaffRsvpReminder } from '../../lib/scheduleService';
import { ScheduleEventDetailProvider } from '../../pages/schedule/ScheduleEventDetailContext';
import { StaffRsvpReminderPanel } from './StaffRsvpReminderPanel';
import type { AuthState } from '../../lib/types';

vi.mock('../../lib/scheduleService', () => ({
    sendStaffRsvpReminder: vi.fn()
}));

const auth: AuthState = {
    user: {
        uid: 'coach-1',
        email: 'coach@example.com',
        displayName: 'Coach One'
    } as any,
    profile: { displayName: 'Coach One' },
    loading: false,
    error: null,
    roles: [],
    isParent: false,
    isCoach: true,
    isAdmin: true,
    isPlatformAdmin: false,
    refresh: vi.fn(),
    signOut: vi.fn()
};

const preview = {
    missingPlayerCount: 2,
    eligibleEmailCount: 3,
    players: [
        { playerId: 'player-1', playerName: 'Avery Smith', parentEmails: ['one@example.com'], hasEligibleParentEmail: true },
        { playerId: 'player-2', playerName: 'Blake Jones', parentEmails: ['two@example.com'], hasEligibleParentEmail: true }
    ]
} as any;

function buildEvent(overrides: Record<string, unknown> = {}) {
    return {
        eventKey: 'team-1::game-1::player-1',
        id: 'game-1',
        teamId: 'team-1',
        childId: 'player-1',
        childName: 'Avery Smith',
        isDbGame: true,
        isCancelled: false,
        isTeamRsvpReminderManager: true,
        ...overrides
    } as any;
}

function createStaffRsvpLoader() {
    return {
        loadBreakdown: vi.fn(),
        loadReminderPreview: vi.fn(),
        invalidateEvent: vi.fn()
    };
}

function renderPanel(eventOverrides: Record<string, unknown> = {}, staffRsvpLoader = createStaffRsvpLoader()) {
    return {
        ...render(
            <ScheduleEventDetailProvider
                value={{
                    auth,
                    event: buildEvent(eventOverrides),
                    childEvents: [buildEvent(eventOverrides)],
                    refreshEvent: vi.fn(),
                    updateEvents: vi.fn()
                }}
            >
                <StaffRsvpReminderPanel staffRsvpLoader={staffRsvpLoader} />
            </ScheduleEventDetailProvider>
        ),
        staffRsvpLoader
    };
}

function TestPanel({
    eventOverrides = {},
    refreshToken = 0,
    staffRsvpLoader
}: {
    eventOverrides?: Record<string, unknown>;
    refreshToken?: number;
    staffRsvpLoader: ReturnType<typeof createStaffRsvpLoader>;
}) {
    const event = buildEvent(eventOverrides);
    return (
        <ScheduleEventDetailProvider
            value={{
                auth,
                event,
                childEvents: [event],
                refreshEvent: vi.fn(),
                updateEvents: vi.fn()
            }}
        >
            <StaffRsvpReminderPanel refreshToken={refreshToken} staffRsvpLoader={staffRsvpLoader} />
        </ScheduleEventDetailProvider>
    );
}

describe('StaffRsvpReminderPanel', () => {
    afterEach(() => {
        cleanup();
        vi.mocked(sendStaffRsvpReminder).mockReset();
        vi.restoreAllMocks();
    });

    it('loads reminder preview and sends a confirmed reminder', async () => {
        const staffRsvpLoader = createStaffRsvpLoader();
        staffRsvpLoader.loadReminderPreview.mockResolvedValue(preview);
        vi.mocked(sendStaffRsvpReminder).mockResolvedValue({
            ...preview,
            emailSentCount: 3
        });

        renderPanel({}, staffRsvpLoader);

        await waitFor(() => {
            expect(screen.getByText('Staff RSVP reminder')).toBeTruthy();
        });
        expect(staffRsvpLoader.loadReminderPreview).toHaveBeenCalledWith(expect.objectContaining({ id: 'game-1' }), auth.user);
        expect(screen.getByText('Preview: 2 no-response players · 3 eligible parent/guardian emails.')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Review players without email' })).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Send reminder' }));

        // #5312: confirmation is the in-app dialog, never window.confirm().
        const dialog = await screen.findByRole('dialog', { name: 'Send RSVP reminder?' });
        expect(
            within(dialog).getByText('Send an RSVP reminder to 2 no-response players? Preview: 3 eligible parent/guardian emails. This posts to team chat. We check RSVPs and email eligibility again when you send, so the email count can change.')
        ).toBeTruthy();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Send reminder' }));

        await waitFor(() => {
            expect(sendStaffRsvpReminder).toHaveBeenCalledWith(expect.objectContaining({ id: 'game-1' }), auth.user, auth.profile);
        });
        expect(screen.getByText('RSVP reminder sent to team chat and 3 parent/guardian emails.')).toBeTruthy();
        expect(screen.getByText('Sent')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Send reminder' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Send again' })).toBeTruthy();
    });

    it('warns about partial email coverage and reveals uncovered players without blocking send', async () => {
        const partialPreview = {
            ...preview,
            eligibleEmailCount: 1,
            players: [
                { playerId: 'player-1', playerName: 'Avery Smith', parentEmails: ['one@example.com'], hasEligibleParentEmail: true },
                { playerId: 'player-2', playerName: 'Blake Jones', parentEmails: [], hasEligibleParentEmail: false }
            ]
        };
        const staffRsvpLoader = createStaffRsvpLoader();
        staffRsvpLoader.loadReminderPreview.mockResolvedValue(partialPreview);
        const confirmSpy = vi.spyOn(window, 'confirm');

        renderPanel({}, staffRsvpLoader);

        expect(await screen.findByText('In this preview, 1 no-response player has no eligible parent/guardian email. We check again when you send.')).toBeVisible();
        expect(screen.queryByText('Blake Jones')).toBeNull();
        const disclosure = screen.getByRole('button', { name: 'Review players without email' });
        expect(disclosure).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(disclosure);
        expect(disclosure).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByText('Blake Jones')).toBeVisible();
        expect(screen.queryByText('Avery Smith')).toBeNull();
        fireEvent.click(disclosure);
        expect(disclosure).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText('Blake Jones')).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Send reminder' }));

        // #5312: cancelling the in-app dialog sends nothing and never touches window.confirm().
        const dialog = await screen.findByRole('dialog', { name: 'Send RSVP reminder?' });
        expect(
            within(dialog).getByText('Send an RSVP reminder to 2 no-response players? Preview: 1 eligible parent/guardian email. This posts to team chat. We check RSVPs and email eligibility again when you send, so the email count can change. In this preview, 1 no-response player has no eligible parent/guardian email.')
        ).toBeTruthy();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

        expect(confirmSpy).not.toHaveBeenCalled();
        expect(sendStaffRsvpReminder).not.toHaveBeenCalled();
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('warns that a zero preview can send email and reports each confirmed send result', async () => {
        const zeroEmailPreview = {
            ...preview,
            eligibleEmailCount: 0,
            players: [
                { playerId: 'player-1', playerName: 'Avery Smith', parentEmails: [], hasEligibleParentEmail: false },
                { playerId: 'player-2', playerName: 'Blake Jones', parentEmails: [], hasEligibleParentEmail: false }
            ]
        };
        const staffRsvpLoader = createStaffRsvpLoader();
        staffRsvpLoader.loadReminderPreview.mockResolvedValue(zeroEmailPreview);
        vi.mocked(sendStaffRsvpReminder)
            .mockResolvedValueOnce({ ...zeroEmailPreview, emailSentCount: 1 })
            .mockResolvedValueOnce({ ...zeroEmailPreview, emailSentCount: 0 });

        renderPanel({}, staffRsvpLoader);

        expect(await screen.findByText('In this preview, 2 no-response players have no eligible parent/guardian email. We check again when you send. Emails may still be sent.')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Send reminder' })).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Send reminder' }));

        // #5312: confirmation is the in-app dialog, never window.confirm().
        const dialog = await screen.findByRole('dialog', { name: 'Send RSVP reminder?' });
        expect(
            within(dialog).getByText('Send an RSVP reminder to 2 no-response players? Preview: 0 eligible parent/guardian emails. This posts to team chat. We check RSVPs and email eligibility again when you send, so the email count can change. Emails may still be sent. In this preview, 2 no-response players have no eligible parent/guardian email.')
        ).toBeTruthy();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Send reminder' }));

        await waitFor(() => {
            expect(sendStaffRsvpReminder).toHaveBeenCalledWith(expect.objectContaining({ id: 'game-1' }), auth.user, auth.profile);
        });
        expect(screen.getByText('RSVP reminder sent to team chat and 1 parent/guardian email.')).toBeVisible();
        expect(sendStaffRsvpReminder).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
        const repeatDialog = screen.getByRole('dialog', { name: 'Send RSVP reminder?' });
        expect(within(repeatDialog).getByText('Send an RSVP reminder to 2 no-response players? Preview: 0 eligible parent/guardian emails. This posts to team chat. We check RSVPs and email eligibility again when you send, so the email count can change. Emails may still be sent. In this preview, 2 no-response players have no eligible parent/guardian email.')).toBeVisible();
        fireEvent.click(within(repeatDialog).getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(sendStaffRsvpReminder).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Send reminder' }));
        expect(await screen.findByText('RSVP reminder sent to team chat. No parent/guardian emails were sent.')).toBeVisible();
        expect(screen.queryByText('RSVP reminder sent to team chat and 1 parent/guardian email.')).toBeNull();
        expect(sendStaffRsvpReminder).toHaveBeenCalledTimes(2);
        expect(staffRsvpLoader.loadReminderPreview).toHaveBeenCalledTimes(1);
    });

    it('reports zero sent emails after a positive preview and keeps repeat reminders confirmed', async () => {
        const staffRsvpLoader = createStaffRsvpLoader();
        staffRsvpLoader.loadReminderPreview.mockResolvedValue(preview);
        vi.mocked(sendStaffRsvpReminder).mockResolvedValue({
            ...preview,
            emailSentCount: 0
        });
        const confirmSpy = vi.spyOn(window, 'confirm');

        renderPanel({}, staffRsvpLoader);

        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Send reminder' })).toBeTruthy();
        });

        fireEvent.click(screen.getByRole('button', { name: 'Send reminder' }));

        // #5312: confirmation is the in-app dialog, never window.confirm().
        const firstDialog = await screen.findByRole('dialog', { name: 'Send RSVP reminder?' });
        fireEvent.click(within(firstDialog).getByRole('button', { name: 'Send reminder' }));

        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Send again' })).toBeTruthy();
        });
        expect(sendStaffRsvpReminder).toHaveBeenCalledTimes(1);

        expect(screen.getByText('RSVP reminder sent to team chat. No parent/guardian emails were sent.')).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
        const cancelDialog = await screen.findByRole('dialog', { name: 'Send RSVP reminder?' });
        expect(within(cancelDialog).getByText('Send an RSVP reminder to 2 no-response players? Preview: 3 eligible parent/guardian emails. This posts to team chat. We check RSVPs and email eligibility again when you send, so the email count can change.')).toBeVisible();
        fireEvent.click(within(cancelDialog).getByRole('button', { name: 'Cancel' }));
        expect(confirmSpy).not.toHaveBeenCalled();
        expect(sendStaffRsvpReminder).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
        const secondDialog = await screen.findByRole('dialog', { name: 'Send RSVP reminder?' });
        fireEvent.click(within(secondDialog).getByRole('button', { name: 'Send reminder' }));

        await waitFor(() => {
            expect(sendStaffRsvpReminder).toHaveBeenCalledTimes(2);
        });
        expect(confirmSpy).not.toHaveBeenCalled();
    });

    it('does not render when there are no missing player RSVPs', async () => {
        const staffRsvpLoader = createStaffRsvpLoader();
        staffRsvpLoader.loadReminderPreview.mockResolvedValue({
            ...preview,
            missingPlayerCount: 0
        });

        renderPanel({}, staffRsvpLoader);

        await waitFor(() => {
            expect(staffRsvpLoader.loadReminderPreview).toHaveBeenCalled();
        });
        expect(screen.queryByText('Staff RSVP reminder')).toBeNull();
    });

    it('loads the latest event object when the reminder preview refreshes', async () => {
        const staffRsvpLoader = createStaffRsvpLoader();
        staffRsvpLoader.loadReminderPreview.mockResolvedValue(preview);

        const { rerender } = render(
            <TestPanel
                eventOverrides={{ location: 'Field 1' }}
                staffRsvpLoader={staffRsvpLoader}
            />
        );

        await waitFor(() => {
            expect(staffRsvpLoader.loadReminderPreview).toHaveBeenCalledTimes(1);
        });

        rerender(
            <TestPanel
                eventOverrides={{ location: 'Field 2' }}
                refreshToken={1}
                staffRsvpLoader={staffRsvpLoader}
            />
        );

        await waitFor(() => {
            expect(staffRsvpLoader.loadReminderPreview).toHaveBeenCalledTimes(2);
        });
        expect(staffRsvpLoader.loadReminderPreview).toHaveBeenLastCalledWith(
            expect.objectContaining({ location: 'Field 2' }),
            auth.user
        );
    });

    it('retries preview loading and recovers from one failed send without resending', async () => {
        const staffRsvpLoader = createStaffRsvpLoader();
        staffRsvpLoader.loadReminderPreview
            .mockRejectedValueOnce(new Error('Preview service unavailable.'))
            .mockResolvedValueOnce(preview);

        renderPanel({}, staffRsvpLoader);

        expect(await screen.findByText('Preview service unavailable.')).toBeVisible();
        const retryButton = screen.getByRole('button', { name: 'Retry preview' });
        expect(retryButton).toBeVisible();

        fireEvent.click(retryButton);

        expect(await screen.findByRole('button', { name: 'Send reminder' })).toBeVisible();
        expect(staffRsvpLoader.loadReminderPreview).toHaveBeenCalledTimes(2);
        expect(screen.queryByText('Preview service unavailable.')).toBeNull();

        let rejectSend!: (error: Error) => void;
        vi.mocked(sendStaffRsvpReminder).mockReturnValueOnce(new Promise((_, reject) => {
            rejectSend = reject;
        }));
        fireEvent.click(screen.getByRole('button', { name: 'Send reminder' }));
        const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Send reminder' });
        fireEvent.click(confirm, { detail: 1 });
        fireEvent.click(confirm, { detail: 2 });

        expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled();
        expect(sendStaffRsvpReminder).toHaveBeenCalledTimes(1);
        rejectSend(new Error('Everyone has already responded.'));
        expect(await screen.findByText('Everyone has already responded.')).toBeVisible();
        expect(screen.queryByText('Sent')).toBeNull();
        await waitFor(() => expect(screen.getByRole('button', { name: 'Send reminder' })).toBeEnabled());
        expect(sendStaffRsvpReminder).toHaveBeenCalledTimes(1);
    });
});
