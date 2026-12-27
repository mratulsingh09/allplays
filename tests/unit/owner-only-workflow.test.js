import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync(new URL('../../.github/workflows/owner-only.yml', import.meta.url), 'utf8');

const script = workflow
    .slice(workflow.indexOf('run: |') + 'run: |'.length)
    .replace(/^ {10}/gm, '');

const OWNER = 211066188;
const APP = 309595148;
const OUTSIDER = 1;
const REPO = 'pauljsnider/allplays';

// Runs the real script. `gh` is replaced by a stub that answers the query from `pages` and logs each status it is asked to post.
function postedStatuses(...pages) {
    const directory = mkdtempSync(join(tmpdir(), 'owner-only-'));
    try {
        const node = (pull) => ({
            headRefOid: pull.sha,
            headRepository: pull.repo ? { nameWithOwner: pull.repo } : null,
            author: pull.author ? { databaseId: pull.author } : null,
            updatedAt: new Date(Date.now() - (pull.daysAgo || 0) * 86400000).toISOString(),
            commits: { nodes: [{ commit: { status: pull.current ? { context: { state: pull.current } } : null } }] }
        });
        const answers = pages.map((pulls) => JSON.stringify({ data: { repository: {
            pullRequests: { nodes: pulls.filter((pull) => !pull.closed).map(node) }
        } } }));
        // Closed pull requests come 50 at a time, and the script has to ask for each page.
        const closed = pages.flat().filter((pull) => pull.closed).map(node);
        for (let page = 0; page === 0 || page * 50 < closed.length; page += 1) {
            writeFileSync(join(directory, page ? `closed-page-${page}.json` : 'closed-.json'), JSON.stringify({ data: { repository: { pullRequests: {
                pageInfo: { hasNextPage: (page + 1) * 50 < closed.length, endCursor: `page-${page + 1}` },
                nodes: closed.slice(page * 50, (page + 1) * 50)
            } } } }));
        }
        writeFileSync(join(directory, 'answer.json'), answers.join('\n'));
        writeFileSync(join(directory, 'posted.txt'), '');
        const stub = `gh() {
            if [[ "$*" == *"states: CLOSED"* ]]; then cat "closed-$(sed -n 's/.* cursor=\\([a-z0-9-]*\\) .*/\\1/p' <<< "$*" | head -1).json"
            elif [[ "$2" == "graphql" ]]; then cat answer.json; else echo "$3 $5" >> posted.txt; fi
        }\n`;
        writeFileSync(join(directory, 'script.sh'), stub + script);
        const result = spawnSync('bash', ['script.sh'], {
            cwd: directory,
            encoding: 'utf8',
            env: { ...process.env, REPO, ALLOWED_AUTHOR_IDS: '211066188 309595148' }
        });
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        return readFileSync(join(directory, 'posted.txt'), 'utf8').split('\n').filter(Boolean)
            .map((line) => line.replace(`repos/${REPO}/statuses/`, ''));
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

describe('owner-only workflow', () => {
    it('starts from an event that uses the master version and that GitHub allows', () => {
        expect(workflow).toMatch(/^  workflow_run:\n    workflows:\n      - pr-fast\n      - pr-closed\n    types:\n      - requested\n      - completed$/m);
        expect(workflow).toMatch(/^  schedule:.*\n    - cron: '11,41 \* \* \* \*'$/m);
        expect(workflow).not.toMatch(/^\s+pull_request(_target)?:/m);
        const prFast = readFileSync(new URL('../../.github/workflows/pr-fast.yml', import.meta.url), 'utf8');
        expect(prFast).toMatch(/^name: pr-fast$/m);
        expect(prFast).toMatch(/^  pull_request:\n    types:\n      - opened\n      - synchronize\n      - reopened\n/m);
    });

    it('looks again when a pull request closes, from a run that can do nothing itself', () => {
        const prClosed = readFileSync(new URL('../../.github/workflows/pr-closed.yml', import.meta.url), 'utf8');
        expect(prClosed).toMatch(/^name: pr-closed$/m);
        expect(prClosed).toMatch(/^  pull_request:\n    types:\n      - closed\n\npermissions: \{\}$/m);
        expect(prClosed).not.toMatch(/\buses:|\$\{\{|: write/);
    });

    it('never touches pull request code', () => {
        expect(workflow).not.toContain('actions/checkout');
        expect(workflow).not.toMatch(/\buses:/);
        expect(script).not.toContain('${{');
    });

    it('can only read the repository and write statuses', () => {
        expect(workflow).toContain('permissions: {}');
        const granted = [...workflow.matchAll(/^\s+([a-z-]+): (read|write)$/gm)].map((match) => `${match[1]}:${match[2]}`);
        expect(granted).toEqual(['contents:read', 'pull-requests:read', 'statuses:write']);
    });

    it('passes the owner and the App, and fails everyone else', () => {
        expect(workflow).toContain(`ALLOWED_AUTHOR_IDS: "${OWNER} ${APP}"`);
        expect(workflow).toContain('context=owner-only');
        expect(postedStatuses([
            { sha: 'a1', author: OWNER, repo: REPO },
            { sha: 'a2', author: APP, repo: REPO },
            { sha: 'b1', author: OUTSIDER, repo: 'outsider/allplays' },
            { sha: 'b2', author: OUTSIDER, repo: REPO },
            { sha: 'b3', author: OWNER, repo: 'pauljsnider/another-repo' },
            { sha: 'b4', author: null, repo: REPO },
            { sha: 'b5', author: OWNER, repo: null }
        ])).toEqual(['a1 state=success', 'a2 state=success', ...['b1', 'b2', 'b3', 'b4', 'b5'].map((sha) => `${sha} state=failure`)]);
    });

    it('gives one answer when an outsider copies the head commit of an owner pull request', () => {
        const mine = { sha: 'aaa', author: OWNER, repo: REPO };
        const copy = { sha: 'aaa', author: OUTSIDER, repo: 'outsider/allplays' };
        expect(postedStatuses([mine, copy])).toEqual(['aaa state=success']);
        expect(postedStatuses([copy], [mine])).toEqual(['aaa state=success']);
    });

    it('takes back a pass when the last owner pull request for a commit closes', () => {
        const mine = { sha: 'aaa', author: OWNER, repo: REPO, current: 'SUCCESS' };
        const copy = { sha: 'aaa', author: OUTSIDER, repo: 'outsider/allplays', current: 'SUCCESS' };
        expect(postedStatuses([{ ...mine, closed: true }, copy])).toEqual(['aaa state=failure']);
        expect(postedStatuses([copy], [{ ...mine, closed: true }])).toEqual(['aaa state=failure']);
        // Without any open pull request too, so that nobody finds the pass later.
        expect(postedStatuses([{ ...mine, closed: true }])).toEqual(['aaa state=failure']);
        // Another open pull request of the owner for the same commit keeps it.
        expect(postedStatuses([{ ...mine, closed: true }, mine, copy])).toEqual([]);
        // Opened again: it passes again.
        expect(postedStatuses([{ ...mine, current: 'FAILURE' }])).toEqual(['aaa state=success']);
    });

    it('finds a leftover pass behind the newest 50, and stops after a week', () => {
        const closed = (count, daysAgo) => Array.from({ length: count }, (_, n) => ({ sha: `old-${daysAgo}-${n}`, author: OWNER, repo: REPO, closed: true, daysAgo }));
        const leftover = { sha: 'left', author: OWNER, repo: REPO, closed: true, current: 'SUCCESS', daysAgo: 2 };
        expect(postedStatuses([...closed(70, 1), leftover])).toEqual(['left state=failure']);
        expect(postedStatuses([...closed(120, 1), leftover])).toEqual(['left state=failure']);
        expect(postedStatuses([...closed(50, 8), { ...leftover, daysAgo: 9 }])).toEqual([]);
    });

    it('leaves closed pull requests alone that have no pass', () => {
        expect(postedStatuses([
            { sha: 'c1', author: OWNER, repo: REPO, closed: true },
            { sha: 'c2', author: OUTSIDER, repo: REPO, closed: true, current: 'FAILURE' }
        ])).toEqual([]);
    });

    it('posts only what is missing or wrong, on every page', () => {
        expect(postedStatuses(
            [{ sha: 'a1', author: OWNER, repo: REPO, current: 'SUCCESS' }, { sha: 'b1', author: OUTSIDER, repo: REPO, current: 'FAILURE' }],
            [{ sha: 'a2', author: OWNER, repo: REPO, current: 'FAILURE' }, { sha: 'b2', author: OUTSIDER, repo: REPO, current: 'SUCCESS' }]
        )).toEqual(['a2 state=success', 'b2 state=failure']);
        expect(postedStatuses([])).toEqual([]);
    });
});
