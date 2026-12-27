// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { Capacitor } from '@capacitor/core';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { ChatConversation, ChatMessage } from '../../../lib/chatService';
import type { AuthState } from '../../../lib/types';

const chatServiceMocks = vi.hoisted(() => ({
  subscribeToTeamChatMessages: vi.fn(),
  loadOlderTeamChatMessages: vi.fn(),
  ensureStaffChatConversation: vi.fn(),
  loadChatRecipientOptions: vi.fn(),
  sendTeamChatMessage: vi.fn(),
  deleteTeamChatMessage: vi.fn(),
  deleteTeamChatAttachments: vi.fn(),
  toggleTeamChatMessageReaction: vi.fn(),
  toggleTeamChatMessagePin: vi.fn(),
  uploadTeamChatAttachment: vi.fn(),
  updateTeamChatLastRead: vi.fn(),
  createTeamChatConversation: vi.fn(),
  muteTeamChatConversation: vi.fn(),
  unmuteTeamChatConversation: vi.fn(),
  getTeamChatMediaItems: vi.fn()
}));

const mockChatTeamState = vi.hoisted(() => ({
  team: { id: 'team-1', name: 'Bears' },
  profile: { fullName: 'Pat Parent' },
  canModerate: true,
  conversations: [
    { id: 'team', type: 'team', name: 'Team chat', participantIds: [], participantRoles: ['team'] },
    { id: 'group-1', type: 'group', name: 'Practice group', participantIds: ['user-1', 'sender-1'], participantRoles: [] }
  ] as ChatConversation[],
  setConversations: vi.fn(),
  selectedConversationId: 'team',
  setSelectedConversationId: vi.fn(),
  loadingContext: false,
  error: null as string | null,
  retryContext: vi.fn(),
  reloadConversations: vi.fn(),
  switchConversation: vi.fn(() => true)
}));

const mockChatSheetsState = vi.hoisted(() => ({
  showConversationSheet: false,
  showAudienceSheet: false,
  showMediaGallery: false,
  showAttachSheet: false,
  showLinkSheet: false,
  showEmailSheet: false,
  openConversationSheet: vi.fn(),
  closeConversationSheet: vi.fn(),
  openAudienceSheet: vi.fn(),
  closeAudienceSheet: vi.fn(),
  openMediaGallery: vi.fn(),
  closeMediaGallery: vi.fn(),
  openAttachSheet: vi.fn(),
  closeAttachSheet: vi.fn(),
  openLinkSheet: vi.fn(),
  closeLinkSheet: vi.fn(),
  openEmailSheet: vi.fn(),
  closeEmailSheet: vi.fn()
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return {
    ...actual,
    useNavigate: () => vi.fn()
  };
});

const nativeAppMock = vi.hoisted(() => ({
  addListener: vi.fn<(_event: 'appStateChange', callback: (state: { isActive: boolean }) => void) => Promise<{ remove: () => Promise<void> }>>()
}));

vi.mock('@capacitor/app', () => ({ App: nativeAppMock }));

vi.mock('../../../lib/useShellLayout', () => ({
  useShellLayout: () => ({ isDesktopWeb: false })
}));

vi.mock('../../../lib/viewLoadTiming', () => ({
  useViewLoadTimer: vi.fn()
}));

vi.mock('../../../lib/chatService', () => chatServiceMocks);
vi.mock('../../../lib/chatAiService', () => ({
  sendAllPlaysChatAnswer: vi.fn()
}));
vi.mock('../../../lib/friendMessageService', () => ({
  canMessageAcceptedFriend: vi.fn().mockResolvedValue(true)
}));
vi.mock('../../../lib/adapters/legacyChatService', () => ({
  validateChatAttachmentCount: () => ({ valid: true })
}));
vi.mock('../../../lib/voiceService', () => ({
  voiceRecognition: {
    isNativeRuntime: () => false,
    hasBrowserSupport: () => false,
    available: vi.fn().mockResolvedValue({ available: false }),
    start: vi.fn(),
    stop: vi.fn()
  }
}));
vi.mock('../hooks/useChatTeam', () => ({
  useChatTeam: () => mockChatTeamState
}));
vi.mock('../hooks/useChatSheets', () => ({
  useChatSheets: () => mockChatSheetsState
}));

import { ChatWindow } from './ChatWindow';

const authState: AuthState = {
  loading: false,
  user: {
    uid: 'user-1',
    email: 'coach@example.com',
    displayName: 'Coach Kim',
    roles: []
  },
  profile: { fullName: 'Coach Kim' },
  roles: [],
  isParent: false,
  isCoach: true,
  isAdmin: false,
  isPlatformAdmin: false,
  refresh: vi.fn().mockResolvedValue(null),
  signOut: vi.fn().mockResolvedValue(undefined),
  error: null
};

function makeMessage(id: string, text: string, seconds: number): ChatMessage {
  return {
    id,
    text,
    senderId: 'sender-1',
    senderName: 'Coach Kim',
    senderEmail: 'coach@example.com',
    createdAt: { seconds },
    reactions: {},
    deleted: false
  } as ChatMessage;
}

describe('ChatWindow foreground subscription lifecycle', () => {
  let activeSubscriptions: Array<{
    teamId: string;
    conversationId: string;
    onMessages: (messages: ChatMessage[], oldestDoc: unknown | null) => void;
    unsubscribe: ReturnType<typeof vi.fn>;
  }>;

  let visibilityState: MockInstance<() => DocumentVisibilityState>;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn()
    });
    visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    mockChatTeamState.selectedConversationId = 'team';
    activeSubscriptions = [];
    chatServiceMocks.subscribeToTeamChatMessages.mockImplementation((teamId, conversationId, onMessages) => {
      const unsubscribe = vi.fn();
      activeSubscriptions.push({ teamId, conversationId, onMessages, unsubscribe });
      return { unsubscribe };
    });
    chatServiceMocks.loadChatRecipientOptions.mockResolvedValue([]);
    chatServiceMocks.updateTeamChatLastRead.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each(['team', 'group-1'])('pauses and resumes %s across browser visibility events', async (conversationId) => {
    mockChatTeamState.selectedConversationId = conversationId;
    const selectedChat = { teamId: 'team-1', conversationId };
    render(
      <MemoryRouter>
        <ChatWindow auth={authState} teamId="team-1" />
      </MemoryRouter>
    );

    await waitFor(() => expect(chatServiceMocks.subscribeToTeamChatMessages).toHaveBeenCalledTimes(1));
    const [initial] = activeSubscriptions;
    expect(initial).toMatchObject(selectedChat);
    expect(initial.unsubscribe).not.toHaveBeenCalled();

    const cachedText = 'Practice starts at 6 PM';
    const cachedMessage = makeMessage('msg-1', cachedText, 100);
    act(() => initial.onMessages([cachedMessage], null));
    expect(await screen.findByText(cachedText)).toBeVisible();

    const emitVisibility = (state: DocumentVisibilityState) => {
      act(() => {
        visibilityState.mockReturnValue(state);
        document.dispatchEvent(new Event('visibilitychange'));
      });
    };

    // Flush each event separately, including duplicates, before asserting the listener counts.
    for (const state of ['hidden', 'hidden', 'visible', 'visible'] as const) {
      emitVisibility(state);

      expect(initial.unsubscribe).toHaveBeenCalledTimes(1);
      expect(chatServiceMocks.subscribeToTeamChatMessages).toHaveBeenCalledTimes(state === 'hidden' ? 1 : 2);
      if (state === 'visible') {
        expect(activeSubscriptions[1]).toMatchObject(selectedChat);
        expect(activeSubscriptions[1].unsubscribe).not.toHaveBeenCalled();
      }
      expect(screen.getByText(cachedText)).toBeVisible();
      expect(screen.queryByText('Loading messages...')).not.toBeInTheDocument();
      expect(screen.queryByText('No messages yet')).not.toBeInTheDocument();
    }

    const resumed = activeSubscriptions[1];
    act(() => resumed.onMessages([cachedMessage, makeMessage('msg-2', 'Bring water bottles', 200)], null));
    expect(await screen.findByText('Bring water bottles')).toBeVisible();
    expect(screen.getAllByText(cachedText)).toHaveLength(1);
    expect(initial.unsubscribe).toHaveBeenCalledTimes(1);
    expect(resumed.unsubscribe).not.toHaveBeenCalled();
    expect(chatServiceMocks.subscribeToTeamChatMessages).toHaveBeenCalledTimes(2);
  });

  it('pauses and resumes the selected chat once across repeated Capacitor lifecycle events', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const { addListener } = nativeAppMock;
    addListener.mockResolvedValue({ remove });
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'isPluginAvailable').mockImplementation((name) => name === 'App');
    expect(document.visibilityState).toBe('visible');

    const view = render(
      <MemoryRouter>
        <ChatWindow auth={authState} teamId="team-1" />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(addListener).toHaveBeenCalledTimes(1);
      expect(chatServiceMocks.subscribeToTeamChatMessages).toHaveBeenCalledTimes(1);
    });
    expect(addListener).toHaveBeenCalledWith('appStateChange', expect.any(Function));
    const emitAppState = addListener.mock.calls[0][1];
    const [initial] = activeSubscriptions;
    const selectedChat = { teamId: 'team-1', conversationId: 'team' };
    expect(initial).toMatchObject(selectedChat);
    expect(initial.unsubscribe).not.toHaveBeenCalled();

    const cachedMessage = makeMessage('msg-1', 'Practice starts at 6 PM', 100);
    act(() => initial.onMessages([cachedMessage], null));
    expect(await screen.findByText('Practice starts at 6 PM')).toBeVisible();

    const expectCachedThread = () => {
      expect(screen.getByText('Practice starts at 6 PM')).toBeVisible();
      expect(screen.queryByText('Loading messages...')).not.toBeInTheDocument();
      expect(screen.queryByText('No messages yet')).not.toBeInTheDocument();
    };

    for (const isActive of [false, false, true, true]) {
      act(() => emitAppState({ isActive }));

      expect(initial.unsubscribe).toHaveBeenCalledTimes(1);
      expect(chatServiceMocks.subscribeToTeamChatMessages).toHaveBeenCalledTimes(isActive ? 2 : 1);
      if (isActive) {
        expect(activeSubscriptions[1]).toMatchObject(selectedChat);
        expect(activeSubscriptions[1].unsubscribe).not.toHaveBeenCalled();
      }
      expectCachedThread();
    }

    const resumed = activeSubscriptions[1];
    act(() => resumed.onMessages([cachedMessage, makeMessage('msg-2', 'Bring water bottles', 200)], null));
    expect(await screen.findByText('Bring water bottles')).toBeVisible();
    expectCachedThread();

    view.unmount();
    expect(addListener).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(initial.unsubscribe).toHaveBeenCalledTimes(1);
    expect(resumed.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
