export function createFinishSummaryDraft(field, checkbox) {
    let revision = 0;
    let authorizedText;
    let pendingAI;

    function choose(update) {
        revision++;
        checkbox.checked = update;
        authorizedText = update ? field.value : undefined;
        pendingAI?.finish(true);
    }

    field.addEventListener('input', () => choose(true));
    checkbox.addEventListener('change', () => choose(checkbox.checked));

    return {
        setAutomatic(text) {
            if (field.value === text) return;
            field.value = text;
            choose(false);
        },
        reset() {
            field.value = '';
            choose(false);
        },
        startAI(cleanup) {
            pendingAI?.finish(true);
            const request = {
                isCurrent: () => pendingAI === request,
                finish(cancelled = false) {
                    if (!request.isCurrent()) return;
                    pendingAI = undefined;
                    cleanup(cancelled);
                },
                accept(text) {
                    if (!request.isCurrent()) return false;
                    request.finish();
                    field.value = text;
                    choose(true);
                    return true;
                }
            };
            pendingAI = request;
            return request;
        },
        submit() {
            pendingAI?.finish(true);
            const submittedRevision = ++revision;
            const summary = authorizedText !== undefined && !authorizedText.trim() ? '' : authorizedText;
            return { revision: submittedRevision, summary };
        },
        consume(submitted) {
            if (revision !== submitted.revision) return;
            // Consume only this save. A newer edit or AI request still belongs to the scorer.
            checkbox.checked = false;
            authorizedText = undefined;
        }
    };
}
