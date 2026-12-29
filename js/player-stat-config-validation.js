export const PLAYER_STAT_CONFIG_ERROR = 'Check the stat configuration before saving.';

const fields = ['id', 'label', 'acronym', 'scope', 'visibility', 'type', 'formula',
    'group', 'format', 'precision', 'rankingOrder', 'topStat'];

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function validOption(row, key, options) {
    return !Object.hasOwn(row, key) || (typeof row[key] === 'string' && options.includes(row[key].trim().toLowerCase()));
}

function canonicalRow(input, normalize) {
    if (!isRecord(input)) return null;
    const row = Object.create(null);
    for (const key of fields) {
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (!descriptor) continue;
        if (!Object.hasOwn(descriptor, 'value')) return null;
        row[key] = descriptor.value;
    }
    for (const key of ['id', 'acronym', 'label']) {
        if (Object.hasOwn(row, key) && typeof row[key] !== 'string') return null;
    }
    if (!validOption(row, 'scope', ['player', 'team']) || !validOption(row, 'visibility', ['public', 'private'])) return null;
    if (Object.hasOwn(row, 'formula') && row.formula !== null && typeof row.formula !== 'string') return null;

    // Follow normalizeDefinition's precedence without using its generated caption as an ID.
    const key = row.id || row.acronym?.trim() || (row.label || row.acronym || '').trim();
    const id = key.toLowerCase().replace(/[^a-z0-9_]+/g, '');
    if (!id) return null;
    const result = normalize({ columns: [], statDefinitions: [row] });
    const list = Object.getOwnPropertyDescriptor(result, 'statDefinitions')?.value;
    if (!Array.isArray(list) || list.length !== 1) return null;
    const canonical = Object.getOwnPropertyDescriptor(list, 0)?.value;
    if (!isRecord(canonical)) return null;
    for (const field of fields) {
        if (Object.getOwnPropertyDescriptor(canonical, field)?.value === undefined) return null;
    }
    return canonical.id === id ? canonical : null;
}

// Compare only explicit rows: normalizing the whole list would merge peers and insert columns.
export function validatePlayerStatConfig(config, normalize) {
    try {
        if (!isRecord(config)) return false;
        const descriptor = Object.getOwnPropertyDescriptor(config, 'statDefinitions');
        if (!descriptor) return true;
        const list = descriptor.value;
        if (!Array.isArray(list)) return false;
        const seen = new Map();
        for (let i = 0; i < list.length; i++) {
            const row = canonicalRow(Object.getOwnPropertyDescriptor(list, i)?.value, normalize);
            if (!row) return false;
            const previous = seen.get(row.id);
            if (previous && fields.some(field => previous[field] !== row[field])) return false;
            seen.set(row.id, row);
        }
        return true;
    } catch {
        return false;
    }
}
