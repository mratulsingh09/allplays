import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(readFileSync('.github/workflows/deploy-prod.yml', 'utf8'));
const detector = workflow.jobs['prepare-deploy'].steps.find((step) => step.name === 'Detect Firebase rules changes').run;
const comparisons = [...detector.matchAll(/git diff --quiet "\$firestore_success_sha" "\$(last_success_sha|GITHUB_SHA)" -- ([\s\S]*?); then/g)]
    .map((match) => ({ target: match[1], command: match[0].replace(/; then$/, '') }));
const inputs = [
    'firestore.rules', 'firestore.indexes.json',
    'scripts/compact-firestore-rules.mjs',
    'scripts/validate-firebase-rules-ci.mjs',
    'scripts/build-certificate-defaults-compat-rules.mjs',
    'scripts/new-generation-helper.mjs',
    'package.json', 'package-lock.json', 'firebase.json',
    '.github/workflows/deploy-prod.yml'
];
let repo;
let base;
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'firestore-generation-diff-'));
    git('init', '-q');
    git('config', 'user.name', 'Regression test');
    git('config', 'user.email', 'test@example.invalid');
    for (const name of [...inputs, 'README.md']) {
        mkdirSync(dirname(join(repo, name)), { recursive: true });
        writeFileSync(join(repo, name), 'baseline\n');
    }
    git('add', '.');
    git('commit', '-qm', 'Baseline');
    base = git('rev-parse', 'HEAD');
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('Firestore generated-artifact deployment identity', () => {
    it.each([...inputs.map((name) => [name, 1]), ['README.md', 0]])('classifies %s for both marker promotion and deployment', (name, expected) => {
        git('reset', '--hard', base);
        writeFileSync(join(repo, name), 'changed\n');
        git('add', name);
        git('commit', '-qm', 'Change one generation input');
        const head = git('rev-parse', 'HEAD');
        expect(comparisons.map(({ target }) => target)).toEqual(['last_success_sha', 'GITHUB_SHA']);
        for (const { command, target } of comparisons) {
            const result = spawnSync('bash', ['-c', command], {
                cwd: repo, encoding: 'utf8',
                env: { ...process.env, firestore_success_sha: base, last_success_sha: head, GITHUB_SHA: head }
            });
            expect(result.status, `${target}: ${result.stderr}`).toBe(expected);
        }
    });
});

describe('certificate release paths (local simulation, not release authorization)', () => {
    const deploy = workflow.jobs.deploy.steps.find(({ name }) => name === 'Deploy Firebase production').run;
    const changed = deploy.slice(deploy.indexOf('if [[ "$FIRESTORE_CONFIG_CHANGED" == "true" ]]'),
        deploy.indexOf('# These event handlers intentionally enable automatic retries'));
    const delayed = deploy.slice(deploy.indexOf('if [[ "$finalize_firestore_rules" == "true" ]]'),
        deploy.indexOf('if [[ "$ADMIN_USER_SEARCH_BACKFILL_NEEDED" == "true" ]]',
            deploy.indexOf('if [[ "$finalize_firestore_rules" == "true" ]]')));
    const readiness = deploy.match(/^native_callable_ready=.*$/m)[0];
    const stubs = [
        'verify_active_firestore_rules() { if [[ "$ACTIVE" == unreadable ]]; then return 2; fi; [[ "$1" == "$ACTIVE" ]]; }',
        'ensure_exact_firestore_ruleset() { echo "$1"; }',
        'activate_firestore_ruleset_with_retry() { if [[ "$2" == "$FAIL_WRITE" ]]; then return 1; fi; echo "write:$2"; }',
        'write_firestore_configuration_blocked_summary() { echo "blocked:$1"; }',
        'write_firestore_finalization_blocked_summary() { echo blocked:finalization; }',
        'write_unrecognized_active_firestore_rules_evidence() { echo unknown; }',
        'retry_firebase_deploy() { echo "deploy:$1"; }',
        'record_component_deployment() { echo marker; }'
    ].join('\n');

    it.each([
        ['final', 'final', 'true', 'true', 0, [], true, false],
        ['prior-final', 'ambiguous', 'false', 'true', 0, ['final'], true, false],
        ['prior-compat', 'compatibility', 'false', 'true', 0, ['compat'], true, false],
        ['compat', 'compatibility', 'false', 'true', 0, [], true, false],
        ['compat', 'compatibility', 'true', 'true', 0, ['final'], true, true],
        ['prior-compat', 'compatibility', 'true', 'true', 0, ['compat', 'final'], true, true],
        ['compat', 'final', 'false', 'true', 0, ['final'], true, false],
        ['unrecognized', 'ambiguous', 'false', 'true', 2, [], false, false],
        ['unreadable', 'ambiguous', 'false', 'true', 2, [], false, false],
        ['prior-compat', 'compatibility', '', 'true', 0, ['compat'], true, false],
        ['prior-compat', 'compatibility', 'false', 'false', 0, [], true, false],
        ['prior-compat', 'compatibility', 'true', 'true', 2, ['compat'], false, true, 'final'],
        ['prior-compat', 'compatibility', 'true', 'true', 1, ['compat'], false, true, 'application']
    ])('matches %s with marker %s, readiness %s and generation change %s',
        (ACTIVE, baseline_firestore_mode, native_callable_ready, FIRESTORE_CONFIG_CHANGED, status, writes, marker, pending, failure = '') => {
            expect(changed).toContain('verify_active_firestore_rules');
            expect(delayed).toContain('write_firestore_finalization_blocked_summary');
            const body = [
                stubs, readiness, changed, 'echo "pending:$finalize_firestore_rules"',
                'if [[ "$FAIL_WRITE" == application ]]; then exit 1; fi',
                'echo application-verified', delayed
            ];
            const result = spawnSync('/bin/bash', ['-e', '-c', body.join('\n')], {
                encoding: 'utf8', env: {
                    PATH: '/dev/null', ACTIVE, baseline_firestore_mode, FIRESTORE_CONFIG_CHANGED, FAIL_WRITE: failure,
                    ...(native_callable_ready ? { CERTIFICATE_DEFAULTS_NATIVE_CALLABLE_READY: native_callable_ready } : {}),
                    GITHUB_SHA: 'fixture', final_firestore_rules: 'final', compatibility_firestore_rules: 'compat',
                    baseline_firestore_rules: 'prior-final', baseline_compatibility_firestore_rules: 'prior-compat',
                    active_recovery_firestore_rules: 'recovery', finalize_firestore_rules: 'false'
                }
            });
            expect(result.status, result.stderr).toBe(status);
            const events = result.stdout.trim().split('\n');
            expect(events.filter((event) => event.startsWith('write:'))).toEqual(writes.map((v) => 'write:' + v));
            expect(events.includes('marker')).toBe(marker);
            expect(events.includes('pending:true')).toBe(pending);
            expect(events.some((event) => event.startsWith('blocked:'))).toBe(status === 2);
            if (pending && !failure) {
                expect(events.indexOf('application-verified')).toBeLessThan(events.indexOf('write:final'));
                expect(events.indexOf('write:final')).toBeLessThan(events.indexOf('marker'));
            }
        });
});
