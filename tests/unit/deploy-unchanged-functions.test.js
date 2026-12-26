import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const { jobs } = parse(readFileSync('.github/workflows/deploy-prod.yml', 'utf8'));
const proof = jobs['prepare-deploy'].steps.find((step) => step.id === 'functions_state').run;
let repo;
const commits = {};
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (name, path) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), `${name}\n`);
    git('add', path);
    git('commit', '-qm', name);
    commits[name] = git('rev-parse', 'HEAD');
};

beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'unchanged-functions-'));
    git('init', '-q');
    git('config', 'user.name', 'Regression test');
    git('config', 'user.email', 'test@example.invalid');
    commit('base', 'functions/index.js');
    commit('page', 'js/page.js');
    commit('server', 'functions/index.js');
    git('revert', '--no-edit', 'HEAD');
    commits.reverted = git('rev-parse', 'HEAD');
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

/** What the step says when these runs came before, newest first. */
function unchanged(head, runs) {
    const bin = join(repo, '.git/bin');
    mkdirSync(bin, { recursive: true });
    const rows = [['own', 'running'], ...(runs ?? [])].map(([name, conclusion], id) => ({ id, conclusion, head_sha: commits[name] ?? '0'.repeat(40) }));
    writeFileSync(join(bin, 'gh'), runs ? `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify({ workflow_runs: rows })}\nJSON\n` : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const output = join(repo, '.git/output');
    writeFileSync(output, '');
    const run = spawnSync('bash', ['-c', proof], {
        cwd: repo, encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: output, GITHUB_SHA: commits[head], GITHUB_RUN_ID: '0', GITHUB_REPOSITORY: 'x/y' }
    });
    expect(run.status, run.stderr).toBe(0);
    return readFileSync(output, 'utf8').trim();
}

describe('leaving out the ordered function deploys', () => {
    it('only when production already runs the same server code', () => {
        expect(unchanged('page', [['base', 'success']])).toBe('unchanged=true');
        expect(unchanged('server', [['page', 'success']])).toBe('unchanged=false');
    });

    it('not after a failed or cancelled deploy that may have changed some functions', () => {
        expect(unchanged('reverted', [['page', 'success']])).toBe('unchanged=true');
        expect(unchanged('reverted', [['server', 'failure'], ['page', 'success']])).toBe('unchanged=false');
        expect(unchanged('reverted', [['server', 'cancelled'], ['page', 'success']])).toBe('unchanged=false');
        expect(unchanged('page', [['page', 'failure'], ['base', 'success']])).toBe('unchanged=true');
    });

    it('not when anything is unknown', () => {
        expect(unchanged('page', null)).toBe('unchanged=false');
        expect(unchanged('page', [])).toBe('unchanged=false');
        expect(unchanged('page', [['base', 'failure']])).toBe('unchanged=false');
        expect(unchanged('page', [['missing', 'success']])).toBe('unchanged=false');
    });

    it('leaves out only the early, ordered deploys, and never when rules changed', () => {
        const steps = jobs.deploy.steps;
        const owner = steps.find((step) => step.name === 'Deploy legacy owner Auth lifecycle compatibility');
        expect(owner.if).toBe("needs.prepare-deploy.outputs.functions_unchanged != 'true' || needs.prepare-deploy.outputs.firestore_changed != 'false'");
        const script = steps.find((step) => step.id === 'firebase_application').run;
        const guarded = script.match(/if \[\[ "\$FUNCTIONS_UNCHANGED" != "true" \|\| "\$FIRESTORE_CONFIG_CHANGED" != "false" \]\]; then\n([\s\S]*?)\nfi\n/)[1];
        expect(guarded.match(/retry_firebase_deploy/g)).toHaveLength(2);
        expect(guarded).toContain('"certificate-signature-inventory-producer"');
        expect(guarded).toContain('"certificate-signature-cleanup-compatibility"');
        expect(script.split('FUNCTIONS_UNCHANGED')).toHaveLength(2);
        expect(script).toContain('retry_firebase_deploy "hosting,functions" "application"');
    });
});
