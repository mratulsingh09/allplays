import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, parsePath, useHref, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { CheckCircle2, KeyRound, LogIn, ShieldCheck, UserPlus, XCircle } from 'lucide-react';
import { AuthFrame } from '../components/AuthFrame';
import { completeAuthNavigation, getSafeAuthNextRoute, isAcceptInviteRoute } from '../lib/authNextRoute';
import { isNativeRuntime } from '../lib/nativeRuntime';
import { openPublicUrl } from '../lib/publicActions';
import {
  clearPendingInvite,
  completeEmailLink,
  getNativeAuthUserId,
  isEmailLink,
  mapLegacyRedirectToAppRoute,
  readPendingInvite,
  redeemInviteForUser,
  rememberPendingInvite,
  resendVerificationEmail,
  snapshotPendingInvite
} from '../lib/authService';
import { getValidatedInviteCode, normalizeInviteCode, redeemSignedInInvite } from '../lib/inviteRedemption';
import type { AuthState } from '../lib/types';
import { createLogger } from '../lib/logger';

const logger = createLogger('accept-invite');

function readEmailForSignIn() {
  try {
    const storage = typeof window !== 'undefined' ? window.localStorage : null;
    return typeof storage?.getItem === 'function' ? storage.getItem('emailForSignIn') || '' : '';
  } catch {
    return '';
  }
}

type InviteSession = {
  routeKey: string;
  uid?: string;
  active: boolean;
  autoStarted: boolean;
  attempt: { code: string } | null;
};

type EmailLinkAttempt = { routeKey: string; uid?: string };

export function AcceptInvite({ auth }: { auth: AuthState }) {
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const nextRoute = getSafeAuthNextRoute(searchParams.get('next'));
  const navigate = useNavigate();
  const uid = auth.user?.uid;
  const pendingInvite = readPendingInvite(uid);
  const urlCode = normalizeInviteCode(searchParams.get('code'));
  const urlType = searchParams.get('type')?.trim().toLowerCase();
  const savedCode = normalizeInviteCode(pendingInvite.code);
  const savedType = pendingInvite.type.trim().toLowerCase();
  const code = urlCode || savedCode;
  const typeForCode = useCallback(
    (value: string) => (value === urlCode && urlType) || (value === savedCode && savedType) || 'parent',
    [urlCode, urlType, savedCode, savedType]
  );
  const displayedInviteType = typeForCode(code);
  const [manualCode, setManualCode] = useState(code);
  const [email, setEmail] = useState(readEmailForSignIn);
  const [state, setState] = useState<'idle' | 'processing' | 'email-link' | 'success' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const routeKey = JSON.stringify([location.key, location.pathname, location.search, location.hash]);
  const usesHashRouter = useHref({ pathname: location.pathname, search: location.search }).includes('#');
  const sessionRef = useRef<InviteSession | null>(null);
  const emailLinkRef = useRef<EmailLinkAttempt | null>(null);
  const redirectTimerRef = useRef<number | null>(null);

  const authUrl = useMemo(() => {
    return buildInviteAuthUrl(code, displayedInviteType, nextRoute);
  }, [code, displayedInviteType, nextRoute]);

  const matchesLiveRoute = useCallback(() => {
    if (!usesHashRouter) return true;
    // The URL may already have changed while HashRouter still renders the old location.
    const live = parsePath(window.location.hash.slice(1));
    const pathname = live.pathname?.startsWith('/') ? live.pathname : '/' + (live.pathname || '');
    return (
      pathname === location.pathname &&
      isAcceptInviteRoute(pathname) &&
      (live.search || '') === location.search &&
      (live.hash || '') === location.hash
    );
  }, [usesHashRouter, location.pathname, location.search, location.hash]);

  const cancelRedirect = useCallback(() => {
    if (redirectTimerRef.current !== null) {
      window.clearTimeout(redirectTimerRef.current);
      redirectTimerRef.current = null;
    }
  }, []);

  useLayoutEffect(() => cancelRedirect, [routeKey, cancelRedirect]);

  useLayoutEffect(() => {
    const previous = sessionRef.current;
    // Keep the duplicate guard when React replays effects on the same route/account.
    if (previous?.routeKey !== routeKey || previous.uid !== uid) {
      const pending = readPendingInvite(uid);
      const initialCode = normalizeInviteCode(new URLSearchParams(location.search).get('code')) || normalizeInviteCode(pending.code);
      const emailLink = emailLinkRef.current;
      const continuingEmailLink =
        previous?.routeKey === routeKey && !previous.uid && !!uid &&
        emailLink?.routeKey === routeKey && (!emailLink.uid || emailLink.uid === uid);
      sessionRef.current = { routeKey, uid, active: true, autoStarted: continuingEmailLink, attempt: null };
      setManualCode(initialCode);
      if (continuingEmailLink) {
        // Auth hydration can commit after the email link already succeeded.
        emailLink.uid = uid;
      } else {
        emailLinkRef.current = null;
        cancelRedirect();
        setState('idle');
        setMessage('');
      }
    }
    const session = sessionRef.current!;
    session.active = true;
    return () => {
      session.active = false;
    };
  }, [routeKey, location.search, uid, cancelRedirect]);

  const scheduleRedirect = useCallback(
    (path: string, isCurrent: () => boolean) => {
      if (!path) return;

      cancelRedirect();
      redirectTimerRef.current = window.setTimeout(() => {
        redirectTimerRef.current = null;
        if (isCurrent()) {
          void completeAuthNavigation(nextRoute || path, navigate, { nativeRuntime: isNativeRuntime(), openHostedAuth: openPublicUrl });
        }
      }, 700);
    },
    [cancelRedirect, navigate, nextRoute]
  );

  const redeem = useCallback(
    async (codeToRedeem: string) => {
      const normalizedCode = normalizeInviteCode(codeToRedeem);
      const inviteType = typeForCode(normalizedCode);
      if (!matchesLiveRoute()) return;
      if (!auth.user) {
        rememberPendingInvite(normalizedCode, inviteType);
        navigate(`${buildInviteAuthUrl(normalizedCode, inviteType, nextRoute)}&mode=login`);
        return;
      }

      const session = sessionRef.current;
      if (!session?.active || session.attempt?.code === normalizedCode) return;
      const attempt = { code: normalizedCode };
      session.attempt = attempt;
      session.autoStarted = true;
      const pendingAtSubmission = snapshotPendingInvite();
      const isCurrent = () =>
        session.active && session.attempt === attempt && matchesLiveRoute() && getNativeAuthUserId() === auth.user?.uid;
      const pendingUnchanged = () => snapshotPendingInvite() === pendingAtSubmission;

      setState('processing');
      setMessage('Processing invite...');

      try {
        const result = await redeemSignedInInvite({
          userId: auth.user.uid,
          code: normalizedCode,
          email: auth.user.email,
          refresh: auth.refresh,
          isCurrent,
          shouldClearPending: pendingUnchanged
        });
        if (!isCurrent()) return;
        setState('success');
        setMessage(result.message);
        scheduleRedirect(result.redirectPath, isCurrent);
      } catch (error: any) {
        if (!isCurrent()) return;
        session.attempt = null;
        if (error?.details?.reason === 'email-verification-required') {
          if (!pendingUnchanged()) {
            setState('idle');
            setMessage('');
            return;
          }
          rememberPendingInvite(normalizedCode, error.details.inviteType || inviteType, auth.user.uid);
          // The verification screen tells the user to open an email, so queue one.
          // A returning user's signup-time email is usually long gone.
          void resendVerificationEmail(nextRoute).catch((verificationError: unknown) => {
            logger.warn('Unable to queue verification for a pending invitation.', { error: verificationError });
          });
          navigate(nextRoute ? `/verify-pending?next=${encodeURIComponent(nextRoute)}` : '/verify-pending', { replace: true });
          return;
        }
        if (isTerminalInviteError(error) && pendingUnchanged() && normalizeInviteCode(readPendingInvite().code) === normalizedCode) {
          // Clear the failed code, not a different invite saved while this link was open.
          clearPendingInvite();
        }
        setState('error');
        setMessage(error?.message || 'Unable to accept this invite.');
      }
    },
    [auth.refresh, auth.user, matchesLiveRoute, navigate, nextRoute, scheduleRedirect, typeForCode]
  );

  useEffect(() => {
    if (isEmailLink(window.location.href) && !auth.user && !emailLinkRef.current) {
      setState('email-link');
      return;
    }

    const session = sessionRef.current;
    if (!auth.loading && auth.user && session && !session.autoStarted && matchesLiveRoute()) {
      // Consume this route/account's initial fallback (even when blank), not later storage writes.
      session.autoStarted = true;
      if (code) void redeem(code);
    }
  }, [auth.loading, auth.user, code, matchesLiveRoute, redeem, routeKey]);

  const handleManualSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (state === 'processing') return;
    emailLinkRef.current = null;
    try {
      const validCode = getValidatedInviteCode(manualCode);
      await redeem(validCode);
    } catch (error: any) {
      setState('error');
      if (sessionRef.current) sessionRef.current.attempt = null;
      setMessage(error?.message || 'Please enter a valid 8-character invite code.');
    }
  };

  const handleEmailLink = async (event: FormEvent) => {
    event.preventDefault();
    if (!matchesLiveRoute() || emailLinkRef.current) return;
    const attempt: EmailLinkAttempt = { routeKey };
    emailLinkRef.current = attempt;
    const pendingAtSubmission = snapshotPendingInvite();
    const isOnRoute = () => !!sessionRef.current?.active && emailLinkRef.current === attempt && matchesLiveRoute();
    const isCurrent = () => isOnRoute() && (!attempt.uid || getNativeAuthUserId() === attempt.uid);
    setState('processing');
    setMessage('Completing sign-in link...');

    try {
      const result = await completeEmailLink(email, window.location.href);
      if (!isOnRoute()) return;
      if (getNativeAuthUserId() !== result.user.uid || (attempt.uid && attempt.uid !== result.user.uid)) {
        emailLinkRef.current = null;
        setState('idle');
        setMessage('');
        return;
      }
      attempt.uid = result.user.uid;
      await auth.refresh();
      if (!isCurrent()) return;
      if (code) {
        const inviteResult = await redeemInviteForUser(result.user.uid, code, result.user.email || email);
        if (!isCurrent()) return;
        if (snapshotPendingInvite() === pendingAtSubmission) clearPendingInvite();
        setState('success');
        setMessage(inviteResult?.message || 'Invite accepted.');
        scheduleRedirect(mapLegacyRedirectToAppRoute(inviteResult?.redirectUrl), isCurrent);
      } else {
        setState('success');
        setMessage('Signed in successfully.');
        scheduleRedirect('/home', isCurrent);
      }
    } catch (error: any) {
      if (!isCurrent()) return;
      emailLinkRef.current = null;
      setState('error');
      setMessage(error?.message || 'Unable to complete this sign-in link.');
    }
  };

  const showInvitePanel = Boolean(code && !auth.user && state !== 'email-link');
  const inviteLoginUrl = `${authUrl}&mode=login`;

  return (
    <AuthFrame eyebrow="Join with code" backTo={showInvitePanel ? inviteLoginUrl : '/auth'} backLabel="Back to sign in">
      <div className="flex items-start gap-3">
        <div className="bg-primary-50 text-primary-700 flex h-11 w-11 flex-none items-center justify-center rounded-xl">
          <UserPlus className="h-6 w-6" aria-hidden="true" />
        </div>
        <div>
          <h1 className="text-2xl font-black text-gray-950">Join ALL PLAYS</h1>
          <p className="mt-1 text-sm leading-6 font-semibold text-gray-600">
            Apply any ALL PLAYS join code, connect everything it grants, then continue to the right place.
          </p>
        </div>
      </div>

      {showInvitePanel ? (
        <div className="border-primary-100 bg-primary-50 mt-4 rounded-xl border p-3">
          <div className="text-primary-700 text-xs font-extrabold tracking-[0.04em] uppercase">Join code entered</div>
          <div className="text-primary-900 mt-1 font-mono text-lg font-black tracking-widest">{code}</div>
          <p className="text-primary-800 mt-1 text-sm font-semibold">We’ll verify this code after you sign in or create your account.</p>
          <div className="mt-3 grid gap-2">
            <Link to={inviteLoginUrl} className="primary-button justify-center">
              <LogIn className="h-4 w-4" aria-hidden="true" />
              Sign in to accept
            </Link>
            <Link to={`${authUrl}&mode=signup`} className="secondary-button justify-center">
              <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              Create account with code
            </Link>
          </div>
        </div>
      ) : null}

      {state === 'email-link' ? (
        <form className="mt-4 space-y-3" onSubmit={handleEmailLink}>
          <p className="text-sm leading-6 font-semibold text-gray-600">Enter the email address that received this invite link.</p>
          <input
            className="auth-input"
            type="email"
            inputMode="email"
            autoComplete="email"
            enterKeyHint="next"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
            placeholder="you@example.com"
          />
          <button type="submit" className="primary-button w-full justify-center">
            Continue
          </button>
        </form>
      ) : null}

      <form className="mt-4 space-y-3" onSubmit={handleManualSubmit}>
        <label className="block">
          <span className="mb-1.5 flex items-center gap-1.5 text-xs font-extrabold tracking-[0.04em] text-gray-500 uppercase">
            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
            Join code
          </span>
          <input
            className="auth-input text-center font-mono tracking-widest uppercase"
            value={manualCode}
            onChange={(event) => setManualCode(event.target.value.toUpperCase())}
            maxLength={8}
            placeholder="XXXXXXXX"
            inputMode="text"
            autoCapitalize="characters"
            autoComplete="one-time-code"
            enterKeyHint="go"
          />
        </label>
        <button type="submit" className="secondary-button w-full justify-center" disabled={state === 'processing'}>
          {auth.user ? 'Apply code' : 'Continue with code'}
        </button>
      </form>

      {state === 'processing' ? <Status icon={KeyRound} message={message} tone="neutral" /> : null}
      {state === 'success' ? <Status icon={CheckCircle2} message={message} tone="success" /> : null}
      {state === 'error' ? <Status icon={XCircle} message={message} tone="error" /> : null}
    </AuthFrame>
  );
}

const terminalInviteMessages = new Set([
  'please enter a valid 8-character invite code',
  'invalid access code',
  'invalid or expired access code',
  'invalid or expired invite code',
  'code already used',
  'code has expired',
  'invite is no longer active',
  'activation code is invalid, expired, or already used',
  'this invite is invalid, expired, revoked, or has already been used',
  'this invite points to a team or player that no longer exists. ask the coach to send a new invite'
]);

function isTerminalInviteError(error: { message?: unknown } | null | undefined) {
  // Some redemption paths replace the original error with a generic message.
  // Keep the saved invite unless the failure identifies a dead or mismatched code.
  const message = String(error?.message || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  return (
    terminalInviteMessages.has(message) ||
    /^(?:parent|co-parent|admin) invite has expired$/.test(message) ||
    /^this invite was sent to .+\. sign in with that email to accept it$/.test(message)
  );
}

function buildInviteAuthUrl(code: string, inviteType: string, nextRoute = '') {
  const params = new URLSearchParams();
  if (nextRoute) params.set('next', nextRoute);
  const normalizedCode = code.trim().toUpperCase();
  if (normalizedCode) {
    params.set('code', normalizedCode);
    params.set('type', inviteType);
  }
  return `/auth?${params.toString()}`;
}

function Status({ icon: Icon, message, tone }: { icon: typeof KeyRound; message: string; tone: 'neutral' | 'success' | 'error' }) {
  const classes = {
    neutral: 'border-primary-100 bg-primary-50 text-primary-800',
    success: 'border-emerald-200 bg-emerald-50 text-emerald-800',
    error: 'border-rose-200 bg-rose-50 text-rose-800'
  };

  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      aria-live={tone === 'error' ? 'assertive' : 'polite'}
      className={`mt-4 flex items-center gap-2 rounded-xl border p-3 text-sm font-bold ${classes[tone]}`}
    >
      <Icon className="h-4 w-4 flex-none" aria-hidden="true" />
      {message}
    </div>
  );
}
