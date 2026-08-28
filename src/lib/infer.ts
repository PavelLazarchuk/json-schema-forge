import { IRField, IRNode, IRPrimitive, IRStringFormat, MAX_ENUM_VALUES, mergeUnion } from './ir';

export interface InferOptions {
    literals: boolean;
    enums: boolean;
}

const MAX_DEPTH = 64;

const DATE_TIME_RE =
    /^(\d{4})-(\d{2})-(\d{2})[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URI_RE = /^[A-Za-z][A-Za-z\d+.-]*:\/\/\S+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6_RE =
    /^(([0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|([0-9a-f]{1,4}:){1,7}:|([0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}|([0-9a-f]{1,4}:){1,5}(:[0-9a-f]{1,4}){1,2}|([0-9a-f]{1,4}:){1,4}(:[0-9a-f]{1,4}){1,3}|([0-9a-f]{1,4}:){1,3}(:[0-9a-f]{1,4}){1,4}|([0-9a-f]{1,4}:){1,2}(:[0-9a-f]{1,4}){1,5}|[0-9a-f]{1,4}:((:[0-9a-f]{1,4}){1,6})|:((:[0-9a-f]{1,4}){1,7}|:))$/i;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
    const date = new Date(Date.UTC(year, month - 1, day));

    return (
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day
    );
}

function isValidTime(hour: number, minute: number, second: number): boolean {
    return hour < 24 && minute < 60 && second <= 60;
}

function stringFormat(value: string): IRStringFormat | undefined {
    const dateTimeMatch = DATE_TIME_RE.exec(value);
    const dateMatch = dateTimeMatch ?? DATE_RE.exec(value);

    if (dateMatch) {
        const [, year, month, day] = dateMatch;

        if (!isValidCalendarDate(Number(year), Number(month), Number(day))) return undefined;
        if (Number.isNaN(Date.parse(value))) return undefined;

        return dateTimeMatch ? 'date-time' : 'date';
    }

    const timeMatch = TIME_RE.exec(value);

    if (timeMatch) {
        const [, hour, minute, second] = timeMatch;

        if (!isValidTime(Number(hour), Number(minute), Number(second))) return undefined;

        return 'time';
    }

    if (UUID_RE.test(value)) return 'uuid';
    if (IPV4_RE.test(value)) return 'ipv4';
    if (IPV6_RE.test(value)) return 'ipv6';
    if (EMAIL_RE.test(value)) return 'email';

    if (URI_RE.test(value)) {
        try {
            new URL(value);
            return 'uri';
        } catch {
            return undefined;
        }
    }

    return undefined;
}

export function inferIR(value: unknown, options: InferOptions): IRNode {
    const root = inferValue(value, options, 0);

    return options.enums ? withEnums(root) : root;
}

function inferValue(value: unknown, options: InferOptions, depth: number): IRNode {
    if (depth > MAX_DEPTH) return { kind: 'unknown' };
    if (value === null) return { kind: 'null' };

    const type = typeof value;
    if (type === 'string' || type === 'number' || type === 'boolean') {
        if (type === 'string') {
            const str = value as string;
            const format = stringFormat(str);

            if (options.literals && !format) {
                return { kind: 'literal', value: str };
            }

            const node: IRPrimitive = { kind: 'primitive', type: 'string' };

            if (format) node.format = format;
            if (options.enums) node.values = new Map([[str, 1]]);

            return node;
        }

        if (options.literals && (type !== 'number' || Number.isFinite(value))) {
            return { kind: 'literal', value: value as string | number | boolean };
        }

        if (type === 'number' && Number.isSafeInteger(value)) {
            return { kind: 'primitive', type: 'number', int: true };
        }

        return { kind: 'primitive', type: type as IRPrimitive['type'] };
    }

    if (Array.isArray(value)) {
        if (value.length === 0) {
            return { kind: 'array', element: { kind: 'unknown' } };
        }

        return {
            kind: 'array',
            element: mergeUnion(value.map(element => inferValue(element, options, depth + 1))),
        };
    }

    if (type === 'object') {
        const fields: IRField[] = Object.entries(value as Record<string, unknown>).map(
            ([key, fieldValue]) => ({
                key,
                node: inferValue(fieldValue, options, depth + 1),
                optional: false,
            })
        );

        return { kind: 'object', name: '', fields };
    }

    return { kind: 'unknown' };
}

function withEnums(node: IRNode): IRNode {
    switch (node.kind) {
        case 'primitive':
            if (
                node.type === 'string' &&
                !node.format &&
                node.values &&
                isEnumCandidate(node.values)
            ) {
                return { kind: 'enum', name: '', values: [...node.values.keys()] };
            }

            return node;
        case 'array':
            node.element = withEnums(node.element);

            return node;
        case 'object':
            for (const field of node.fields) field.node = withEnums(field.node);

            return node;
        case 'union':
            node.options = node.options.map(withEnums);

            return node;
        default:
            return node;
    }
}

function isEnumCandidate(values: Map<string, number>): boolean {
    if (values.size < 2 || values.size > MAX_ENUM_VALUES) return false;

    let total = 0;

    for (const count of values.values()) total += count;

    return total > values.size;
}
