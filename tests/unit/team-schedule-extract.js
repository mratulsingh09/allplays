export function teamScheduleHelpers(source) {
    return ['isDbScheduleCancelled', 'isCompletedScheduleGame', 'getDistinctCompletedScheduleGames', 'hasFiniteScheduleScore']
        .map(name => {
            const helper = source.match(new RegExp(`^        function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^        \\}`, 'm'));
            if (!helper) throw new Error(`Missing team schedule helper: ${name}`);
            return helper[0];
        }).join('\n');
}
