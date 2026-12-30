import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const rules = readFileSync(new URL('../../storage.rules', import.meta.url), 'utf8');
const mediaRules = extractAthleteProfileMediaRules();

function extractAthleteProfileMediaRules() {
    const mediaRulesStart = rules.indexOf('match /athlete-profile-media/{userId}/{profileId}/{fileName}');
    expect(mediaRulesStart).toBeGreaterThan(-1);

    const mediaRulesEnd = rules.indexOf('match /', mediaRulesStart + 1);
    return rules.slice(mediaRulesStart, mediaRulesEnd === -1 ? undefined : mediaRulesEnd);
}

function profileMatchesPathOwner({ userId, profileParentUserId = userId, profileExists = true }) {
    return profileExists && profileParentUserId === userId;
}

function canCreateAthleteProfileMedia({ authUid, userId, profileParentUserId = userId, profileExists = true, objectExists = false, size, contentType }) {
    const signedIn = authUid !== null;
    const requiresPathOwner = rules.includes('isVerifiedForSensitiveWrite() && request.auth.uid == userId');
    const pathOwnerAllowed = !requiresPathOwner || authUid === userId;
    const hasAllowedSize = size > 0 && size <= 100 * 1024 * 1024;
    const hasAllowedContentType = contentType.startsWith('image/') || contentType.startsWith('video/');

    return signedIn && pathOwnerAllowed &&
        profileMatchesPathOwner({ userId, profileParentUserId, profileExists }) &&
        !objectExists && hasAllowedSize && hasAllowedContentType;
}

function canGetAthleteProfileMedia({ authUid, userId, profileParentUserId = userId, profilePrivacy = 'private', profileExists = true }) {
    const signedIn = authUid !== null;
    const isOwner = authUid === userId;
    const isPublicProfile = profileExists && profilePrivacy === 'public';

    return profileMatchesPathOwner({ userId, profileParentUserId, profileExists }) &&
        ((signedIn && isOwner) || isPublicProfile);
}

function canDeleteAthleteProfileMedia({ authUid, userId, profileParentUserId = userId, profileExists = true }) {
    const signedIn = authUid !== null;
    const requiresPathOwner = rules.includes('isVerifiedForSensitiveWrite() && request.auth.uid == userId');
    const pathOwnerAllowed = !requiresPathOwner || authUid === userId;

    return signedIn && pathOwnerAllowed &&
        profileMatchesPathOwner({ userId, profileParentUserId, profileExists });
}

describe('athlete profile Storage rules', () => {
    it('allows profile owners to read and upload image/video media within limits', () => {
        expect(rules).toContain('function canReadAthleteProfileMedia(userId, profileId)');
        expect(rules).toContain('return athleteProfileMatchesPathOwner(userId, profileId) &&');
        expect(mediaRules).toContain('allow get: if canReadAthleteProfileMedia(userId, profileId);');
        expect(mediaRules).toContain('allow list: if false;');
        expect(mediaRules).toContain('allow create: if canMutateAthleteProfileMedia(userId, profileId) &&');
        expect(rules).toContain('isVerifiedForSensitiveWrite() && request.auth.uid == userId');
        expect(rules).toContain('function athleteProfileMatchesPathOwner(userId, profileId)');
        expect(rules).toContain('athleteProfileMatchesPathOwner(userId, profileId) &&');
        expect(mediaRules).toContain('request.resource.size > 0');
        expect(mediaRules).toContain('request.resource.size <= 100 * 1024 * 1024');
        expect(mediaRules).toContain('isAllowedAthleteProfileMediaUploadType(request.resource.contentType);');
        expect(mediaRules).toContain('allow delete: if canMutateAthleteProfileMedia(userId, profileId);');
        expect(mediaRules).toContain('allow update: if false;');

        expect(canGetAthleteProfileMedia({
            authUid: 'parent-1',
            userId: 'parent-1'
        })).toBe(true);

        expect(canCreateAthleteProfileMedia({
            authUid: 'parent-1',
            userId: 'parent-1',
            size: 1024,
            contentType: 'image/png'
        })).toBe(true);
    });

    it('denies unrelated signed-in users from reading private profile media', () => {
        expect(rules).toContain("firestore.exists(profilePath)");
        expect(rules).toContain("firestore.get(profilePath).data.get('privacy', 'private') == 'public'");

        expect(canGetAthleteProfileMedia({
            authUid: 'parent-2',
            userId: 'parent-1',
            profilePrivacy: 'private'
        })).toBe(false);

        expect(canCreateAthleteProfileMedia({
            authUid: 'parent-2',
            userId: 'parent-1',
            size: 1024,
            contentType: 'video/mp4'
        })).toBe(false);

        expect(canDeleteAthleteProfileMedia({
            authUid: 'parent-2',
            userId: 'parent-1'
        })).toBe(false);
    });

    it('allows public athlete profile media reads for non-owners', () => {
        expect(canGetAthleteProfileMedia({
            authUid: 'viewer-1',
            userId: 'parent-1',
            profilePrivacy: 'public'
        })).toBe(true);

        expect(canGetAthleteProfileMedia({
            authUid: 'viewer-1',
            userId: 'parent-1',
            profilePrivacy: 'public',
            profileExists: false
        })).toBe(false);
    });

    it('allows logged-out viewers to read media for public athlete profiles only', () => {
        expect(canGetAthleteProfileMedia({
            authUid: null,
            userId: 'parent-1',
            profilePrivacy: 'public'
        })).toBe(true);

        expect(canGetAthleteProfileMedia({
            authUid: null,
            userId: 'parent-1',
            profilePrivacy: 'private'
        })).toBe(false);
    });

    it('denies public-profile piggyback objects when the path user does not own the profile', () => {
        const piggybackCase = {
            authUid: 'attacker-1',
            userId: 'attacker-1',
            profileParentUserId: 'parent-1',
            profilePrivacy: 'public'
        };

        expect(canCreateAthleteProfileMedia({
            ...piggybackCase,
            size: 1024,
            contentType: 'image/png'
        })).toBe(false);
        expect(canGetAthleteProfileMedia(piggybackCase)).toBe(false);
        expect(canDeleteAthleteProfileMedia(piggybackCase)).toBe(false);
    });

    it('requires the owned profile document to exist before create or delete', () => {
        expect(canCreateAthleteProfileMedia({
            authUid: 'parent-1',
            userId: 'parent-1',
            profileExists: false,
            size: 1024,
            contentType: 'video/mp4'
        })).toBe(false);
        expect(canDeleteAthleteProfileMedia({
            authUid: 'parent-1',
            userId: 'parent-1',
            profileExists: false
        })).toBe(false);
    });

    it('accepts exactly 100 MiB for a new object, but not one extra byte or a replacement', () => {
        const upload = { authUid: 'parent-1', userId: 'parent-1', contentType: 'video/mp4' };
        const limit = 100 * 1024 * 1024;
        expect(canCreateAthleteProfileMedia({ ...upload, size: limit })).toBe(true);
        expect(canCreateAthleteProfileMedia({ ...upload, size: limit + 1 })).toBe(false);
        expect(canCreateAthleteProfileMedia({ ...upload, size: limit, objectExists: true })).toBe(false);
    });

    it('restricts athlete profile uploads to image and video content types', () => {
        expect(rules).toContain('function isAllowedAthleteProfileMediaUploadType(contentType)');
        expect(rules).toContain("contentType.matches('image/.*')");
        expect(rules).toContain("contentType.matches('video/.*')");
    });
});

it('guards public reads and client media mutations during a server hold', () => {
    expect(rules).toContain("!('mediaHold' in firestore.get(profilePath).data)");
    expect(rules).toContain('/documents/athleteProfilePrivacyOperations/$(profileId)');
    expect(mediaRules).toContain('canMutateAthleteProfileMedia(userId, profileId)');
});

describe('athlete media lookup budget', () => {
    const helper = (name) => rules.match(new RegExp(`^    function ${name}\\([^)]*\\) \\{[\\s\\S]+?^    \\}`, 'm'))?.[0] ?? '';
    const lookups = (name) => Array.from(helper(name).matchAll(/firestore\.(?:exists|get)\(([^)]+(?:\)\/documents\/[^)]+\))?)\)/g), (match) => match[1]);

    it('ties the distinct-path trace to the exact short-circuit branches and their call sites', () => {
        const profilePath = 'let profilePath = /databases/(default)/documents/athleteProfiles/$(profileId);';
        for (const name of ['athleteProfileMatchesPathOwner', 'canReadAthleteProfileMedia', 'canMutateAthleteProfileMedia']) {
            expect(helper(name)).toContain(profilePath);
        }
        expect(lookups('athleteProfileMatchesPathOwner')).toEqual(['profilePath', 'profilePath']);
        expect(lookups('canReadAthleteProfileMedia')).toEqual(['profilePath', 'profilePath']);
        expect(lookups('canMutateAthleteProfileMedia')).toEqual(['profilePath']);
        expect(lookups('satisfiesVerificationClaims')).toEqual([]);
        expect(lookups('isVerifiedForSensitiveWrite')).toEqual(['policyPath', 'policyPath', 'policyPath']);
        expect(helper('isVerifiedForSensitiveWrite')).toContain('let policyPath = /databases/(default)/documents/securityPolicies/verifiedEmail;');
        expect(helper('satisfiesVerificationClaims')).toMatch(
            /return request\.auth\.token\.get\('email', null\) == null \|\|\s+request\.auth\.token\.get\('email_verified', false\) == true \|\|\s+request\.auth\.token\.get\('email_verification_exempt', false\) == true;/
        );
        expect(helper('isVerifiedForSensitiveWrite')).toMatch(/isSignedIn\(\) &&\s+\(satisfiesVerificationClaims\(\) \|\|\s+!firestore\.exists\(policyPath\)/);
        expect(helper('hasAthleteProfileMediaOperation')).toMatch(
            /return firestore\.exists\(\/databases\/\(default\)\/documents\/athleteProfilePrivacyOperations\/\$\(profileId\)\);/
        );
        expect(helper('hasAthleteProfileMediaOperation').match(/firestore\.(get|exists)\(/g)).toHaveLength(1);
        expect(helper('canReadAthleteProfileMedia')).toMatch(
            /return athleteProfileMatchesPathOwner\(userId, profileId\) &&\s+\(\(isSignedIn\(\) && request\.auth\.uid == userId\) \|\|\s+\(firestore\.get\(profilePath\)\.data\.get\('privacy', 'private'\) == 'public' &&\s+!\('mediaHold' in firestore\.get\(profilePath\)\.data\) &&\s+!hasAthleteProfileMediaOperation\(profileId\)\)\);/
        );
        expect(helper('canMutateAthleteProfileMedia')).toMatch(
            /return isVerifiedForSensitiveWrite\(\) && request\.auth\.uid == userId &&\s+athleteProfileMatchesPathOwner\(userId, profileId\) &&\s+!\('mediaHold' in firestore\.get\(profilePath\)\.data\) &&\s+\(!satisfiesVerificationClaims\(\) \|\| !hasAthleteProfileMediaOperation\(profileId\)\);/
        );
        expect(mediaRules.match(/allow [^;]+;/g)).toEqual([
            'allow get: if canReadAthleteProfileMedia(userId, profileId);',
            'allow list: if false;',
            'allow create: if canMutateAthleteProfileMedia(userId, profileId) &&\n        resource == null &&\n        request.resource.size > 0 &&\n        request.resource.size <= 100 * 1024 * 1024 &&\n        isAllowedAthleteProfileMediaUploadType(request.resource.contentType);',
            'allow delete: if canMutateAthleteProfileMedia(userId, profileId);',
            'allow update: if false;'
        ]);
    });

    function trace(method, { signedIn = true, owner = true, claim = true, policyAllows = true,
        profileMatches = true, publicProfile = true, held = false } = {}) {
        const paths = new Set();
        const read = (path, condition) => { paths.add(path); return condition; };
        const matchingProfile = () => read('profile', profileMatches);
        if (method === 'get') {
            matchingProfile() && ((signedIn && owner) ||
                (publicProfile && !held && read('operation', true)));
        } else if (method === 'create' || method === 'delete') {
            signedIn && (claim || read('policy', policyAllows)) && owner && matchingProfile() &&
                !held && (!claim || read('operation', true));
        }
        return [...paths];
    }

    it.each([
        ['get', {}, ['profile']],
        ['get', { signedIn: false }, ['profile', 'operation']],
        ['get', { owner: false }, ['profile', 'operation']],
        ['get', { owner: false, held: true }, ['profile']],
        ['get', { owner: false, publicProfile: false }, ['profile']],
        ['get', { profileMatches: false }, ['profile']],
        ...['create', 'delete'].flatMap((method) => [
            [method, {}, ['profile', 'operation']],
            [method, { claim: false }, ['policy', 'profile']],
            [method, { held: true }, ['profile']],
            [method, { owner: false, claim: false }, ['policy']],
            [method, { claim: false, policyAllows: false }, ['policy']],
            [method, { signedIn: false }, []]
        ]),
        ['list', {}, []],
        ['update', {}, []]
    ])('%s with %j only reads %j', (method, inputs, paths) => {
        const result = trace(method, inputs);
        expect(result).toEqual(paths);
        expect(result.length).toBeLessThanOrEqual(2);
    });
});
