import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function isIdentifierCharacter(character) {
    return /[A-Za-z0-9_$]/.test(character || '');
}

function minifyFirestoreRulesSource(rulesSource) {
    let result = '';
    let quote = '';
    let escaped = false;
    let inLineComment = false;
    let pendingWhitespace = false;

    for (let index = 0; index < rulesSource.length; index += 1) {
        const character = rulesSource[index];
        const nextCharacter = rulesSource[index + 1];

        if (inLineComment) {
            if (character === '\n') {
                inLineComment = false;
                pendingWhitespace = true;
            }
            continue;
        }

        if (quote) {
            result += character;
            if (escaped) {
                escaped = false;
            } else if (character === '\\') {
                escaped = true;
            } else if (character === quote) {
                quote = '';
            }
            continue;
        }

        if (character === '"' || character === "'") {
            quote = character;
            pendingWhitespace = false;
            result += character;
            continue;
        }

        if (character === '/' && nextCharacter === '/') {
            inLineComment = true;
            index += 1;
            continue;
        }

        if (/\s/.test(character)) {
            pendingWhitespace = true;
            continue;
        }

        if (pendingWhitespace && result) {
            const previousCharacter = result[result.length - 1];
            if (
                (isIdentifierCharacter(previousCharacter) && isIdentifierCharacter(character))
                || (isIdentifierCharacter(previousCharacter) && character === '/')
            ) {
                result += ' ';
            }
        }

        pendingWhitespace = false;
        result += character;
    }

    return result;
}

// Matches quoted spans before identifiers, so escaped quotes and rule-like text
// inside literals are invisible to both the identifier scan and the pruner.
const quotedSpan = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;

function scanIdentifiers(source) {
    const tokens = new RegExp(quotedSpan.source + '|([A-Za-z_][A-Za-z0-9_$]*)', 'g');
    return [...source.matchAll(tokens)].filter((token) => token[1]).map((token) => {
        const { 1: name, index: start } = token;
        const end = start + name.length;
        const prefix = start - 'function '.length;
        const bare = source[end] === '(' && source[start - 1] !== '.' && source[start - 1] !== '$';
        const declaration = bare && prefix >= 0 && source.startsWith('function ', prefix)
            && !isIdentifierCharacter(source[prefix - 1]) && source[prefix - 1] !== '.';
        return { name, start, end, bare, declaration };
    });
}

function shortenFirestoreRuleFunctionNames(rulesSource, reserved) {
    const tokens = scanIdentifiers(rulesSource);
    const counts = new Map(tokens.filter(({ declaration }) => declaration).map(({ name }) => [name, 0]));
    for (const { name, bare, declaration } of tokens) {
        if (bare && !declaration && counts.has(name)) counts.set(name, counts.get(name) + 1);
    }

    const replacements = new Map();
    let slot = 0;
    for (const [name] of [...counts].sort((a, b) => b[1] - a[1])) {
        let alias;
        do {
            alias = slot < 26 ? String.fromCharCode(65 + slot) : 'f' + (slot - 26).toString(36);
            slot += 1;
        } while (reserved.has(alias));
        replacements.set(name, alias);
    }

    let result = '';
    let cursor = 0;
    for (const { name, start, end, bare } of tokens) {
        if (!bare || !replacements.has(name)) continue;
        result += rulesSource.slice(cursor, start) + replacements.get(name);
        cursor = end;
    }
    return result + rulesSource.slice(cursor);
}

// An `allow <methods>: if false;` statement can never grant access: a request is
// allowed when any matching allow statement is true, and denied by default. Drop
// these no-ops from the deployed artifact only; the source keeps explicit denies
// for reviewers and tests. Matches only the exact minified statement form.
// Firestore rejects empty match bodies, so match blocks left without any
// declaration (which likewise grant nothing) are removed too, innermost first.
function dropNoOpDenyStatements(minified) {
    const literals = [];
    // A tab cannot occur in minified code outside a literal and cannot match
    // the whitespace-free paths in the empty-match pattern.
    let result = minified.replace(quotedSpan, (literal) => {
        literals.push(literal);
        return '\t';
    }).replace(/(?<=^|[{;}])allow [a-z]+(?:,[a-z]+)*:if false;/g, '');
    const emptyMatch = /match (?:\/(?:\{[^{}\s]*\}|[^/{};\s]+))+\{\}/g;
    let previous;
    do {
        previous = result;
        result = result.replace(emptyMatch, '');
    } while (result !== previous);
    let index = 0;
    return result.replace(/\t/g, () => literals[index++]);
}

export function prepareFirestoreRulesForRenaming(rulesSource) {
    return dropNoOpDenyStatements(minifyFirestoreRulesSource(rulesSource));
}

export function compactFirestoreRules(rulesSource) {
    const minified = minifyFirestoreRulesSource(rulesSource);
    const reserved = new Set(scanIdentifiers(minified).map(({ name }) => name));
    return `${shortenFirestoreRuleFunctionNames(dropNoOpDenyStatements(minified), reserved)}\n`;
}

function main() {
    const [inputPath, outputPath] = process.argv.slice(2);
    if (!inputPath || !outputPath) {
        throw new Error('Usage: node scripts/compact-firestore-rules.mjs <input> <output>');
    }

    writeFileSync(outputPath, compactFirestoreRules(readFileSync(inputPath, 'utf8')));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main();
}
