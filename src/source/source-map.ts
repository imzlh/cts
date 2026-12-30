export type SourceMapInput = string | Uint8Array | object;

interface SourceMap {
    version: number;
    file?: string;
    sources: string[];
    sourceRoot?: string;
    sourcesContent?: Array<string | null>;
    names: string[];
    mappings: string;
}

const engine = import.meta.use('engine');
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const MAX_COORDINATE = 0x7fffffff;

function readSourceMap(input: SourceMapInput): SourceMap {
    const value = typeof input === 'string' ? JSON.parse(input)
        : input instanceof Uint8Array ? JSON.parse(engine.decodeString(input)) : input;
    if (value === null || typeof value !== 'object' || value.version !== 3 ||
        typeof value.mappings !== 'string' || value.sections !== undefined ||
        !Array.isArray(value.sources) || value.sources.length === 0 ||
        value.sources.some((source: unknown) => typeof source !== 'string') || !Array.isArray(value.names) ||
        value.names.some((name: unknown) => typeof name !== 'string')) {
        throw new Error('Source-map composition requires a flat version 3 map with sources.');
    }
    return value;
}

function decodeMappings(map: SourceMap): number[][][] {
    let sourceIndex = 0;
    let sourceLine = 0;
    let sourceColumn = 0;
    let nameIndex = 0;
    return map.mappings.split(';').map(encodedLine => {
        if (encodedLine.length === 0) return [];
        let generatedColumn = 0;
        return encodedLine.split(',').map(encodedSegment => {
            const fields: number[] = [];
            let cursor = 0;
            while (cursor < encodedSegment.length) {
                let value = 0;
                let multiplier = 1;
                let digit: number;
                do {
                    digit = BASE64.indexOf(encodedSegment[cursor++] ?? '');
                    if (digit < 0 || multiplier > 0x40000000) {
                        throw new Error('Invalid source-map VLQ value.');
                    }
                    value += (digit & 31) * multiplier;
                    multiplier *= 32;
                    if (value > 0xffffffff || (digit & 32) !== 0 && cursor === encodedSegment.length) {
                        throw new Error('Invalid source-map VLQ value.');
                    }
                } while ((digit & 32) !== 0);
                fields.push((value & 1) === 0 ? Math.floor(value / 2) : -Math.floor(value / 2));
            }
            if (fields.length !== 1 && fields.length !== 4 && fields.length !== 5) {
                throw new Error('Invalid source-map segment.');
            }
            const previousColumn = generatedColumn;
            generatedColumn += fields[0]!;
            if (generatedColumn < previousColumn || generatedColumn > MAX_COORDINATE) {
                throw new Error('Source-map columns must be sorted and nonnegative.');
            }
            fields[0] = generatedColumn;
            if (fields.length > 1) {
                sourceIndex += fields[1]!;
                sourceLine += fields[2]!;
                sourceColumn += fields[3]!;
                if (sourceIndex < 0 || sourceIndex >= map.sources.length || sourceLine < 0 || sourceLine > MAX_COORDINATE ||
                    sourceColumn < 0 || sourceColumn > MAX_COORDINATE) {
                    throw new Error('Invalid source mapping coordinate.');
                }
                fields[1] = sourceIndex;
                fields[2] = sourceLine;
                fields[3] = sourceColumn;
                if (fields.length === 5) {
                    nameIndex += fields[4]!;
                    if (nameIndex < 0 || nameIndex >= map.names.length) {
                        throw new Error('Invalid source-map name index.');
                    }
                    fields[4] = nameIndex;
                }
            }
            return fields;
        });
    });
}

export function validateSourceMap(input: SourceMapInput): void {
    decodeMappings(readSourceMap(input));
}

function findSegment(line: number[][] | undefined, column: number): number[] | undefined {
    if (!line) return undefined;
    let start = 0;
    let end = line.length;
    while (start < end) {
        const middle = (start + end) >>> 1;
        if (line[middle]![0]! <= column) start = middle + 1;
        else end = middle;
    }
    return line[start - 1];
}

function encodeValue(value: number): string {
    let encoded = '';
    let remaining = Math.abs(value) * 2 + (value < 0 ? 1 : 0);
    do {
        let digit = remaining % 32;
        remaining = Math.floor(remaining / 32);
        if (remaining > 0) digit |= 32;
        encoded += BASE64[digit];
    } while (remaining > 0);
    return encoded;
}

function encodeMappings(lines: number[][][]): string {
    let sourceIndex = 0;
    let sourceLine = 0;
    let sourceColumn = 0;
    let nameIndex = 0;
    return lines.map(line => {
        let generatedColumn = 0;
        return line.map(segment => {
            let encoded = encodeValue(segment[0]! - generatedColumn);
            generatedColumn = segment[0]!;
            if (segment.length > 1) {
                encoded += encodeValue(segment[1]! - sourceIndex) + encodeValue(segment[2]! - sourceLine) +
                    encodeValue(segment[3]! - sourceColumn);
                sourceIndex = segment[1]!;
                sourceLine = segment[2]!;
                sourceColumn = segment[3]!;
                if (segment.length === 5) {
                    encoded += encodeValue(segment[4]! - nameIndex);
                    nameIndex = segment[4]!;
                }
            }
            return encoded;
        }).join(',');
    }).join(';');
}

export function traceSourceMap(
    input: SourceMapInput,
    generatedLine: number,
    generatedColumn: number,
): { line: number; column: number } | null {
    const lines = decodeMappings(readSourceMap(input));
    const original = findSegment(lines[generatedLine], generatedColumn);
    return original && original.length > 1
        ? { line: original[2]!, column: original[3]! }
        : null;
}

export function composeSourceMaps(outerInput: SourceMapInput, innerInput: SourceMapInput): SourceMap {
    const outer = readSourceMap(outerInput);
    const inner = readSourceMap(innerInput);
    if (outer.sources.length !== 1) {
        throw new Error('Source-map composition requires one generated source.');
    }
    const innerLines = decodeMappings(inner);
    const names: string[] = [];
    const nameIndices = new Map<string, number>();
    const lines = decodeMappings(outer);
    for (const line of lines) {
        for (const segment of line) {
            const original = segment.length > 1 ? findSegment(innerLines[segment[2]!], segment[3]!) : undefined;
            if (!original || original.length === 1) {
                segment.length = 1;
                continue;
            }
            const name = original.length === 5 ? inner.names[original[4]!]
                : segment.length === 5 ? outer.names[segment[4]!] : undefined;
            segment.length = 4;
            segment[1] = original[1]!;
            segment[2] = original[2]!;
            segment[3] = original[3]!;
            if (name !== undefined) {
                let nameIndex = nameIndices.get(name);
                if (nameIndex === undefined) {
                    nameIndex = names.length;
                    names.push(name);
                    nameIndices.set(name, nameIndex);
                }
                segment.push(nameIndex);
            }
        }
    }
    return {
        version: 3,
        file: outer.file,
        sources: inner.sources,
        sourceRoot: inner.sourceRoot,
        sourcesContent: inner.sourcesContent,
        names,
        mappings: encodeMappings(lines),
    };
}
