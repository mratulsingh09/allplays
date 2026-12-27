import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const source = readFileSync('.github/workflows/parent-coverage-census.yml', 'utf8');
const workflow = parseYaml(source);
const provisionSource = readFileSync('.github/workflows/parent-coverage-provision.yml', 'utf8');
const provisionWorkflow = parseYaml(provisionSource);

describe('parent coverage workflow trust boundary', () => {
    it('is manual serialized and least privilege', () => {
        expect(source).toContain('workflow_dispatch:');
        expect(source).not.toContain('pull_request:');
        expect(source).not.toContain('pull_request_target:');
        expect(workflow.permissions).toEqual({ actions: 'read', contents: 'read', deployments: 'read' });
        expect(workflow.concurrency).toEqual({
            group: 'parent-coverage-census',
            'cancel-in-progress': false
        });
    });

    it('runs only trusted master code with protected credentials', () => {
        const job = workflow.jobs['run-contract'];
        expect(job.if).toBe("github.ref == 'refs/heads/master'");
        expect(job.environment).toEqual({ name: 'production-smoke' });
        const checkout = job.steps.find((step) => step.name === 'Checkout trusted census runner');
        expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
        expect(checkout.with).toEqual({ ref: 'master', 'persist-credentials': false });
        expect(source).not.toContain('actions/checkout@v');
    });

    it('accepts only one exact declarative contract file from the campaign branch', () => {
        const validation = workflow.jobs['run-contract'].steps.find(
            (step) => step.name === 'Validate immutable request'
        ).run;
        expect(validation).toContain('^paulbot/parent-coverage-census-[0-9]{8}$');
        expect(validation).toContain('[[ "$ref_sha" == "$CONTRACT_SHA" ]]');
        expect(validation).toContain("[[ \"$(jq -r '.parents | length' <<<\"$commit_json\")\" == \"1\" ]]");
        expect(validation).toContain("[[ \"$(jq -r '.files | length' <<<\"$commit_json\")\" == \"1\" ]]");
        expect(validation).toContain('[[ "$(jq -r \'.files[0].filename // ""\' <<<"$commit_json")" == "$expected_path" ]]');
        expect(source).toContain('Download declarative contract as untrusted data');
        expect(source).toContain('Validate contract boundary');
    });

    it.each([['P13', 0], ['P36', 1]])('matches a P13 request against a %s-only commit', (fileId, status) => {
        const validation = workflow.jobs['run-contract'].steps.find(
            (step) => step.name === 'Validate immutable request'
        ).run;
        const sha = 'a'.repeat(40);
        const response = JSON.stringify({ parents: [{}], files: [{ filename: `tests/parent-census/contracts/${fileId}.json` }] });
        const result = spawnSync('bash', ['-c', `
            gh() {
                case "$*" in
                    *git/ref/heads/*) printf '%s' "$CONTRACT_SHA" ;;
                    *commits/*) printf '%s' "$FAKE_COMMIT" ;;
                    *) return 2 ;;
                esac
            }
            ${validation}
        `], {
            encoding: 'utf8',
            env: {
                PATH: process.env.PATH, WORKFLOW_ID: 'P13', CONTRACT_SHA: sha,
                CONTRACT_REF: 'paulbot/parent-coverage-census-20261227',
                CONTRACT_DIGEST: 'b'.repeat(64), GITHUB_REPOSITORY: 'synthetic/allplays',
                FAKE_COMMIT: response
            }
        });
        expect(result.error).toBeUndefined();
        expect(result.stderr).toBe('');
        expect(result.status).toBe(status);
    });

    it('does not paste workflow-dispatch inputs directly into shell', () => {
        for (const step of workflow.jobs['run-contract'].steps.filter((candidate) => candidate.run)) {
            expect(step.run).not.toMatch(/\$\{\{\s*inputs\./);
        }
    });

    it('re-audits both census actors as unprivileged immediately before execution', () => {
        const steps = workflow.jobs['run-contract'].steps;
        const runIndex = steps.findIndex((step) => step.name === 'Run one parent workflow contract');
        const fixtureAudits = steps.filter((step) => /Audit (?:primary|peer) parent fixture as unprivileged/.test(step.name));
        expect(fixtureAudits).toHaveLength(2);
        expect(fixtureAudits.every((step) => step.env.SMOKE_FIXTURE_MODE === 'audit')).toBe(true);
        expect(fixtureAudits.every((step) => step.env.SMOKE_REQUIRE_UNPRIVILEGED_PARENT === 'true')).toBe(true);
        expect(fixtureAudits.map((step) => steps.indexOf(step))).toEqual([runIndex - 2, runIndex - 1]);
    });

    it('runs P08 with its independently provisioned team and player target', () => {
        const runStep = workflow.jobs['run-contract'].steps.find(
            (step) => step.name === 'Run one parent workflow contract'
        );
        expect(runStep.env.PARENT_CENSUS_REDEMPTION_TEAM_ID).toBe('${{ vars.PARENT_CENSUS_REDEMPTION_TEAM_ID }}');
        expect(runStep.env.PARENT_CENSUS_REDEMPTION_PLAYER_ID).toBe('${{ vars.PARENT_CENSUS_REDEMPTION_PLAYER_ID }}');
    });

    it('has no mailbox credential or mailbox-audit dependency', () => {
        expect(source).not.toContain('PARENT_CENSUS_MAILBOX_');
        expect(provisionSource).not.toContain('PARENT_CENSUS_MAILBOX_');
        expect(provisionSource).not.toContain('Audit protected mailbox grant');
    });
});

describe('parent coverage provisioning workflow trust boundary', () => {
    it('is manual protected and runs only trusted master code', () => {
        expect(provisionSource).toContain('workflow_dispatch:');
        expect(provisionWorkflow.permissions).toEqual({ contents: 'read' });
        const job = provisionWorkflow.jobs.provision;
        expect(job.environment).toEqual({ name: 'production-smoke' });
        expect(job.if).toBe("github.ref == 'refs/heads/master'");
        const checkout = job.steps.find((step) => step.name === 'Checkout trusted provisioner');
        expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
        expect(checkout.with).toEqual({ ref: 'master', 'persist-credentials': false });
    });

    it('passes dispatch input through the environment rather than shell interpolation', () => {
        for (const step of provisionWorkflow.jobs.provision.steps.filter((candidate) => candidate.run)) {
            expect(step.run).not.toMatch(/\$\{\{\s*inputs\./);
        }
    });

    it('rejects primary and peer fixtures that carry privileged identities or access', () => {
        const identityStep = provisionWorkflow.jobs.provision.steps.find(
            (step) => step.name === 'Validate protected fixture identities'
        );
        expect(identityStep.run).toContain('[[ "$primary" != "$admin" && "$primary" != "$staff" ]]');
        const fixtureSteps = provisionWorkflow.jobs.provision.steps.filter(
            (step) => /parent fixture$/.test(step.name)
        );
        expect(fixtureSteps).toHaveLength(2);
        expect(fixtureSteps.every((step) => step.env.SMOKE_REQUIRE_UNPRIVILEGED_PARENT === 'true')).toBe(true);
    });

    it('provisions P08 against a separately configured team and player target', () => {
        const inviteStep = provisionWorkflow.jobs.provision.steps.find(
            (step) => step.name === 'Audit or repair lifecycle invite'
        );
        expect(inviteStep.env.PARENT_CENSUS_REDEMPTION_TEAM_ID).toBe('${{ vars.PARENT_CENSUS_REDEMPTION_TEAM_ID }}');
        expect(inviteStep.env.PARENT_CENSUS_REDEMPTION_PLAYER_ID).toBe('${{ vars.PARENT_CENSUS_REDEMPTION_PLAYER_ID }}');
        expect(inviteStep.env.PARENT_CENSUS_STAFF_EMAIL).toBe('${{ secrets.SMOKE_STAFF_EMAIL }}');
        expect(inviteStep.env.PARENT_CENSUS_STAFF_PASSWORD).toBe('${{ secrets.SMOKE_STAFF_PASSWORD }}');
    });
});
