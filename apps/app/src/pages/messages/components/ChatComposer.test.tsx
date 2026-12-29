// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Composer } from './ChatComposer';

vi.mock('lucide-react', () => {
    const Icon = () => null;
    return {
        Bot: Icon,
        Loader2: Icon,
        Mail: Icon,
        Mic: Icon,
        MoreHorizontal: Icon,
        Paperclip: Icon,
        Send: Icon,
        Users: Icon,
        X: Icon
    };
});

vi.mock('../../../lib/chatLogic', () => ({
    getChatMentionInsertion: vi.fn((_text: string, _mentionLabel: string, cursorPosition = 0) => ({ cursorPosition })),
    hasAllPlaysMention: vi.fn(() => false)
}));

function renderComposer(overrides: Partial<Parameters<typeof Composer>[0]> = {}) {
    const props: Parameters<typeof Composer>[0] = {
        teamName: 'Bears',
        text: 'draft',
        filePreviews: [],
        sending: false,
        composerNotice: '',
        aiThinking: false,
        voiceListening: false,
        voiceSupported: true,
        canModerate: true,
        canSendTeamEmail: true,
        mentionSuggestions: [],
        mentionSuggestionsLoading: false,
        mentionTriggerActive: false,
        audienceSummary: 'Everyone',
        onCursorChange: vi.fn(),
        onTextChange: vi.fn(),
        onSubmit: vi.fn(),
        onAttach: vi.fn(),
        onPasteImages: vi.fn(),
        onRemoveFile: vi.fn(),
        onVoice: vi.fn(),
        onAudience: vi.fn(),
        onTeamEmail: vi.fn(),
        onMention: vi.fn(),
        onRecipientMention: vi.fn(),
        ...overrides
    };
    render(<Composer {...props} />);
    return props;
}

describe('Chat Composer', () => {
    afterEach(() => {
        cleanup();
    });

    it('blocks typing and actions while a chat sheet is open', () => {
        const props = renderComposer({ disabled: true });
        const textarea = screen.getByPlaceholderText('Message Bears') as HTMLTextAreaElement;

        expect(textarea.disabled).toBe(true);
        expect((screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByRole('button', { name: 'Add attachment' }) as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByRole('button', { name: 'Voice to text' }) as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByRole('button', { name: 'Open staff actions' }) as HTMLButtonElement).disabled).toBe(true);

        fireEvent.change(textarea, { target: { value: 'background edit' } });
        fireEvent.submit(textarea.closest('form')!);

        expect(props.onTextChange).not.toHaveBeenCalled();
        expect(props.onSubmit).not.toHaveBeenCalled();
    });

    it('adds pasted images to the message instead of inserting clipboard text', () => {
        const props = renderComposer();
        const textarea = screen.getByPlaceholderText('Message Bears');
        const image = new File(['image'], 'clipboard.png', { type: 'image/png' });

        expect(screen.getByText('Paste an image here or add an attachment')).toBeTruthy();
        fireEvent.paste(textarea, {
            clipboardData: {
                items: [{
                    kind: 'file',
                    type: 'image/png',
                    getAsFile: () => image
                }],
                files: [image]
            }
        });

        expect(props.onPasteImages).toHaveBeenCalledWith([image]);
        expect(props.onTextChange).not.toHaveBeenCalled();
    });

    it('retains audience and Team Email in Staff actions', () => {
        const props = renderComposer();

        expect(screen.queryByText('Audience: Everyone')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Open Team Email' })).toBeNull();
        expect(screen.queryByRole('menu', { name: 'Staff actions' })).toBeNull();

        const staffActions = screen.getByRole('button', { name: 'Open staff actions' });
        expect(staffActions.getAttribute('aria-expanded')).toBe('false');
        fireEvent.click(staffActions);

        expect(staffActions.getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByRole('menu', { name: 'Staff actions' })).toBeTruthy();
        expect(screen.getByRole('menuitem', { name: /Message audience.*Current: Everyone/i })).toBeTruthy();
        expect(screen.getByRole('menuitem', { name: 'Team Email' })).toBeTruthy();

        fireEvent.click(screen.getByRole('menuitem', { name: /Message audience/i }));

        expect(props.onAudience).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('menu', { name: 'Staff actions' })).toBeNull();

        fireEvent.click(staffActions);
        fireEvent.click(screen.getByRole('menuitem', { name: 'Team Email' }));

        expect(props.onTeamEmail).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('menu', { name: 'Staff actions' })).toBeNull();
    });

    it.each(['', 'draft'])('opens Team Email without submitting or changing chat text (%j)', (chatText) => {
        const props = renderComposer({ text: chatText });
        const announcement = screen.getByRole('button', {
            name: 'New announcement',
            description: 'Opens Team Email'
        });
        const staffActions = screen.getByRole('button', { name: 'Open staff actions' });
        if (chatText) fireEvent.click(staffActions);

        expect(announcement.getAttribute('type')).toBe('button');
        fireEvent.click(announcement);

        expect(props.onTeamEmail).toHaveBeenCalledTimes(1);
        expect(props.onSubmit).not.toHaveBeenCalled();
        expect(props.onTextChange).not.toHaveBeenCalled();
        expect((screen.getByPlaceholderText('Message Bears') as HTMLTextAreaElement).value).toBe(chatText);
        expect(staffActions.getAttribute('aria-expanded')).toBe('false');
        expect(screen.queryByRole('menu', { name: 'Staff actions' })).toBeNull();
    });

    it('does not open an announcement with the composer disabled', () => {
        const props = renderComposer({ disabled: true });
        const announcement = screen.getByRole('button', { name: 'New announcement' }) as HTMLButtonElement;

        expect(announcement.disabled).toBe(true);
        fireEvent.click(announcement);

        expect(props.onTeamEmail).not.toHaveBeenCalled();
        expect(props.onSubmit).not.toHaveBeenCalled();
    });

    it('keeps the Team Email menu option where only email is available', () => {
        const props = renderComposer({ canModerate: false });

        expect(screen.queryByRole('button', { name: 'New announcement' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Open staff actions' }));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Team Email' }));

        expect(props.onTeamEmail).toHaveBeenCalledTimes(1);
    });

    it('does not offer announcements when only moderation is available', () => {
        renderComposer({ canSendTeamEmail: false });

        expect(screen.queryByRole('button', { name: 'New announcement' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Open staff actions' }));
        expect(screen.queryByRole('menuitem', { name: 'Team Email' })).toBeNull();
        expect(screen.getByRole('menuitem', { name: /Message audience/ })).toBeTruthy();
    });

    it('does not expose staff actions without moderator permissions', () => {
        renderComposer({ canModerate: false, canSendTeamEmail: false });

        expect(screen.queryByRole('button', { name: 'New announcement' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Open staff actions' })).toBeNull();
        expect(screen.queryByRole('menu', { name: 'Staff actions' })).toBeNull();
    });
});
