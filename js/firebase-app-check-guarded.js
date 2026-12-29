// App-only companion: the ordinary REST helper and its versioned legacy consumers
// retain their own lifetime. Only provider failures enter monitoring here.
import { isPrimaryFirebaseRestRequest } from './firebase-app-check-rest.js';

function report(check) {
    const status = {
        timestamp: new Date().toISOString(), state: 'token-error', provider: 'rest',
        error: { message: 'App Check operation failed.' }
    };
    check();
    globalThis.__ALLPLAYS_APP_CHECK_STATUS__ = status;
    check();
    console.warn('[app-check] Firebase App Check token was unavailable for a REST request.', status);
    if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
        const event = new globalThis.CustomEvent('allplays:app-check-status', { detail: status });
        check();
        globalThis.dispatchEvent(event);
    }
}

export async function getGuardedPrimaryAppCheckHeaders(headers, requestUrl, check) {
    const copy = { ...headers };
    check();
    if (isPrimaryFirebaseRestRequest(requestUrl)) {
        const initialization = globalThis.__allplaysPrimaryAppCheckInitialization;
        let failed = false, result;
        check();
        try { if (initialization) await initialization; } catch { failed = true; }
        check();
        const getter = globalThis.__allplaysPrimaryAppCheckTokenGetter;
        if (!failed && typeof getter === 'function') {
            check();
            try { result = await getter(false); } catch { failed = true; }
            check();
        }
        if (failed || result?.error != null || result?.internalError != null) report(check);
        else if (typeof result?.token === 'string' && result.token) copy['X-Firebase-AppCheck'] = result.token;
    }
    check();
    return copy;
}
