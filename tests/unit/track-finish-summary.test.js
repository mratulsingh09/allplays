import { describe, expect, it, vi } from 'vitest';
import { createFinishSummaryDraft } from '../../js/track-finish-summary.js';

function setup() {
    const field = Object.assign(new EventTarget(), { value: '' });
    const checkbox = Object.assign(new EventTarget(), { checked: false });
    const draft = createFinishSummaryDraft(field, checkbox);
    const check = (checked = true) => {
        checkbox.checked = checked;
        checkbox.dispatchEvent(new Event('change'));
    };
    const edit = (value) => {
        field.value = value;
        field.dispatchEvent(new Event('input'));
    };
    return { field, checkbox, draft, check, edit };
}

describe('finish summary draft', () => {
    it('does not authorize resumed or changed notes; a no-op preserves consent', () => {
        const { draft, check, checkbox } = setup();
        draft.setAutomatic('resumed');
        expect(draft.submit().summary).toBeUndefined();
        check();
        draft.setAutomatic('resumed');
        expect(draft.submit().summary).toBe('resumed');
        draft.setAutomatic('resumed\nnew note');
        draft.setAutomatic('resumed');
        expect(checkbox.checked).toBe(false);
        expect(draft.submit().summary).toBeUndefined();
    });

    it('clears blank drafts, preserves nonblank whitespace and keeps the email draft on uncheck', () => {
        const { draft, check, edit, field } = setup();
        check();
        expect(draft.submit().summary).toBe('');
        edit('  \n ');
        expect(draft.submit().summary).toBe('');
        edit('  First\nSecond  ');
        expect(draft.submit().summary).toBe('  First\nSecond  ');
        check(false);
        expect(draft.submit().summary).toBeUndefined();
        expect(field.value).toBe('  First\nSecond  ');
    });

    it.each(['new AI', 'edit', 'choice', 'reset', 'submit', 'note'])('invalidates stale AI on %s', (action) => {
        const { draft, edit, check, field } = setup();
        const cleanup = vi.fn();
        const nextCleanup = vi.fn();
        const first = draft.startAI(cleanup);
        const actions = {
            'new AI': () => draft.startAI(nextCleanup),
            edit: () => edit('manual'),
            choice: () => check(),
            reset: () => draft.reset(),
            submit: () => draft.submit(),
            note: () => draft.setAutomatic('new note')
        };
        actions[action]();
        const existing = field.value;
        expect(first.isCurrent()).toBe(false);
        expect(first.accept('stale result')).toBe(false);
        first.finish();
        expect(field.value).toBe(existing);
        expect(cleanup).toHaveBeenCalledExactlyOnceWith(true);
        expect(nextCleanup).not.toHaveBeenCalled();
    });

    it('accepts current AI but consumes only the saved revision', () => {
        const { draft, checkbox, field, edit } = setup();
        const cleanup = vi.fn();
        expect(draft.startAI(cleanup).accept('AI draft')).toBe(true);
        expect(cleanup).toHaveBeenCalledExactlyOnceWith(false);
        expect(checkbox.checked).toBe(true);
        const first = draft.submit();
        expect(draft.submit().summary).toBe(first.summary); // Finish failure did not consume.
        edit('new edit');
        draft.consume(first);
        const second = draft.submit();
        expect(second.summary).toBe('new edit');
        draft.consume(second);
        expect(draft.submit().summary).toBeUndefined();
        expect(field.value).toBe('new edit');
    });
});
