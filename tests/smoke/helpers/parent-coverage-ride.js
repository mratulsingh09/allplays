import { expect } from '@playwright/test';
import { interpolateTemplate } from '../../../scripts/parent-coverage-contract.mjs';
import { buildAppSmokeUrl } from './app-auth.js';

const wait = { timeout: 15_000 };
const button = (root, name) => root.getByRole('button', { name, exact: true })
    .and(root.locator('button:not([href])'));

export function createRideRunner(contract, variables, appBaseUrl, reload) {
    const url = buildAppSmokeUrl(appBaseUrl, interpolateTemplate(contract.steps.find((step) => step.action === 'goto').route, variables));
    const run = variables.RUN_MARKER;
    const attempt = process.env.GITHUB_RUN_ATTEMPT || '1';
    const marker = `${run}-p21-${attempt}`;
    if (!run || marker.length > 160 || !/^[1-9]\d*$/.test(attempt)) throw new Error('Invalid P21 marker');
    const save = contract.steps.find((step) => step.target?.name === 'Save');
    let beforeSave;
    let offerId;
    let uncertain = false;

    function assertEvent(page) {
        if (page.url() !== url) throw new Error('P21 left the selected event');
    }

    async function ready(page) {
        assertEvent(page);
        const heading = page.getByRole('heading', { name: 'Rideshare', exact: true });
        await expect(heading).toBeVisible(wait);
        const section = page.locator('section[data-ride-event]').filter({ has: heading });
        await expect(section).toHaveAttribute('data-ride-ready', 'true', wait);
        if (await section.getAttribute('data-ride-team') !== variables.TEAM_ID ||
            await section.getAttribute('data-ride-event') !== variables.EVENT_ID) {
            throw new Error('Wrong active P21 event');
        }
        assertEvent(page);
        return section;
    }

    const marked = (section) => section.locator('[data-ride-note]').and(section.getByText(marker, { exact: true }));

    async function status(section, expected) {
        const note = marked(section);
        await expect(note).toBeVisible(wait);
        if (await note.textContent() !== marker) throw new Error('Inexact P21 note');
        const card = note.locator('xpath=ancestor::article');
        const id = await card.getAttribute('data-ride-id');
        if (!id || !/^[a-zA-Z0-9_-]+$/.test(id) || !beforeSave || beforeSave.includes(id) || (offerId && id !== offerId) ||
            await card.getAttribute('data-ride-owner') !== 'true') {
            throw new Error('P21 could not verify the new driver offer');
        }
        offerId = id;
        const owned = card.and(section.locator(`article[data-ride-id="${id}"][data-ride-owner="true"]`));
        const control = owned.getByRole('button', { name: /^(Close|Reopen)$/ });
        await expect(control).toBeVisible(wait);
        await expect(control).toBeEnabled(wait);
        if (expected) await expect(control).toHaveAccessibleName(expected, wait);
        return control;
    }

    async function execute(page, step, phase) {
        const name = step.target.name;
        const cleanup = phase === 'cleanup';
        const finalClose = cleanup && step.mutationId === save.mutationId;
        if (cleanup) {
            // Never reopen after a lost acknowledgement. Reconcile from a fresh
            // read and only converge on closed for the original creation.
            if (uncertain && !finalClose) return;
            assertEvent(page);
            await reload(page);
        }
        const section = await ready(page);
        if (name === 'Rideshare') return;
        if (name === 'Offer Ride') {
            const toggle = button(section, name);
            await expect(toggle).toBeVisible(wait);
            if (step.action === 'click') await toggle.click(wait);
            return;
        }
        let target;
        if (name === 'Close' || name === 'Reopen') {
            target = await status(section, finalClose ? undefined : name);
            if (step.action === 'expectVisible') return;
            if (finalClose && await target.innerText() === 'Reopen') return;
            // Bind the click to the checked state, not a toggle that could flip.
            target = target.and(button(section, name));
        } else {
            const form = section.locator('form');
            await expect(form).toBeVisible(wait);
            const field = form.getByLabel(name, { exact: true });
            if (step.action === 'fill') return field.fill(name === 'Note' ? marker : step.value, wait);
            if (step.action === 'select') return field.selectOption({ label: step.option }, wait);
            if (name !== 'Save' || step !== save || cleanup) throw new Error('Unexpected P21 action');
            target = button(form, 'Save');
            await expect(target).toBeEnabled(wait);
            await expect(form.getByLabel('Note', { exact: true })).toHaveValue(marker, wait);
            if (beforeSave || await marked(section).count()) throw new Error('Existing P21 marker');
            // A workflow rerun shares the run ID. Never adopt an earlier
            // attempt, or create another ride while that attempt is still open.
            for (const prior of await section.locator('[data-ride-note]').filter({ hasText: run }).all()) {
                const text = await prior.textContent();
                if (text !== run && !text.startsWith(run + '-p21-')) continue;
                const card = prior.locator('xpath=ancestor::article');
                if (await card.getAttribute('data-ride-owner') !== 'true' ||
                    await button(card, 'Reopen').count() !== 1 || await button(card, 'Close').count()) {
                    throw new Error('Unresolved earlier P21 offer');
                }
            }
            beforeSave = await section.locator('article').evaluateAll((cards) => cards.map((c) => c.dataset.rideId));
        }
        assertEvent(page);
        await target.click(wait);
        await status(await ready(page), name === 'Close' ? 'Reopen' : 'Close');
        if (finalClose) {
            await reload(page);
            await status(await ready(page), 'Reopen');
        }
        uncertain = false;
    }

    return {
        async execute(page, step, phase) {
            try {
                await execute(page, step, phase);
            } catch (error) {
                uncertain = true;
                throw error;
            }
        },
        needsReconciliation(step) {
            return Boolean(beforeSave) && step.mutationId === save.mutationId;
        }
    };
}
