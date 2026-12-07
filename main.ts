import { createConfig, findProjectRoot, loadConfigFile, parseSize } from './src/config';
import { err, ErrorKind, fatal, formatError } from './src/errors';
import { installEventReceiver, PRIORITY_FALLBACK } from './src/runtime/event-mux';
import { resources } from './src/runtime/resources';
import { createStandaloneLoader } from './src/runtime/standalone';
import type { ConfigOptions } from './src/types';
import { cwd, dirname, fileUrlToPath, joinPaths, resolvePath, schemeId, toFileUrl, toPosixPath } from './src/utils/path';
import { version } from './package.json';

const console = import.meta.use('console');
const engine = import.meta.use('engine');
const os = import.meta.use('os');
const worker = import.meta.use('worker');

const BOOLEAN_FLAGS: Record<string, Partial<ConfigOptions>> = {
    '--no-lock': { disableLock: true },
    '--frozen': { frozen: true },
    '--cached-only': { cachedOnly: true },
    '--disable-cache': { enableCache: false },
    '--no-http': { enableHttp: false },
    '--no-jsr': { enableJsr: false },
    '--no-node': { enableNode: false },
    '--no-oxc': { enableOxc: false },
    '--silent': { silent: true },
};

interface Invocation {
    readonly action: 'run' | 'eval' | 'help' | 'version';
    readonly config: Partial<ConfigOptions>;
    readonly input?: string;
}

function parseInvocation(argv: readonly string[]): Invocation {
    const config: Partial<ConfigOptions> = {};
    let action: Invocation['action'] = 'run';
    let command = false;
    for (let index = 0; index < argv.length; index++) {
        const token = argv[index]!;
        if (!command && (token === 'run' || token === 'eval')) {
            action = token;
            command = true;
            continue;
        }
        if (token === '--help' || token === '-h' || !command && token === 'help') {
            return { action: 'help', config };
        }
        if (token === '--version' || token === '-v' || !command && token === 'version') {
            return { action: 'version', config };
        }
        if (token === '--') return { action, config, input: argv[index + 1] };
        if (!token.startsWith('-')) return { action, config, input: token };
        if (Object.hasOwn(BOOLEAN_FLAGS, token)) {
            Object.assign(config, BOOLEAN_FLAGS[token]);
            continue;
        }
        const equal = token.indexOf('=');
        const name = equal === -1 ? token : token.slice(0, equal);
        if (!['--cache-dir', '--lock-dir', '--memory-limit', '--max-stack-size', '--eval', '-e'].includes(name)) {
            throw err(ErrorKind.InvalidSpecifier, `Unknown option '${token}'; use cts --help`);
        }
        const value = equal === -1 ? argv[++index] : token.slice(equal + 1);
        if (value === undefined || equal === -1 && value.startsWith('--')) {
            throw err(ErrorKind.InvalidSpecifier, `Option '${name}' requires a value`);
        }
        switch (name) {
            case '--cache-dir': config.cacheDir = value; break;
            case '--lock-dir': config.lockDir = value; break;
            case '--memory-limit': config.memoryLimit = parseSize(value); break;
            case '--max-stack-size': config.maxStackSize = parseSize(value); break;
            default: return { action: 'eval', config, input: value };
        }
    }
    return { action, config };
}

function showHelp(): void {
    console.log(`cts/${version} — TypeScript module loader for circu.js

Usage:
  cts [run] [options] <entry> [args...]
  cts eval [options] <code> [args...]
  cts --eval <code> [args...]

Options:
  --cache-dir <path>       Source and compiled-artifact cache
  --lock-dir <path>        Read an existing cts.lock from this directory
  --no-lock               Use in-memory resolution state
  --frozen                Require existing lock resolutions
  --cached-only           Refuse dependency downloads
  --disable-cache         Disable compiled-artifact caching
  --no-http / --no-jsr     Disable the corresponding protocols
  --no-node / --no-oxc     Disable Node resolution or OXC acceleration
  --memory-limit <size>    Engine memory limit, such as 256MB
  --max-stack-size <size>  Engine stack limit, such as 4MB
  --silent                Suppress loader progress
  --help, -h              Print help
  --version, -v           Print version

Options stop at the entry or code. Native os.args remains unchanged.
Cache installation, tasks, and compatibility APIs belong to the host application.`);
}

function entryPath(raw: string): string {
    return schemeId(raw) === null ? resolvePath(toPosixPath(raw)) : raw;
}

function entryDirectory(entry: string): string {
    const scheme = schemeId(entry);
    return scheme === 'file' ? dirname(fileUrlToPath(entry)) : scheme === null ? dirname(entry) : cwd();
}

async function run(invocation: Invocation): Promise<void> {
    const { input, action } = invocation;
    if (input === undefined || action === 'run' && input.length === 0) {
        throw err(ErrorKind.InvalidSpecifier, `cts ${action} requires ${action === 'eval' ? 'code' : 'an entry'}; use cts --help`);
    }
    const entry = action === 'eval' ? joinPaths(cwd(), '<eval>.ts') : entryPath(input);
    const directory = entryDirectory(entry);
    const config = createConfig({
        ...loadConfigFile(directory),
        npmConfigDir: findProjectRoot(directory) ?? directory,
        ...invocation.config,
    });
    const loader = createStandaloneLoader(config);
    const stopEvents = installEventReceiver('cts-standalone', (name, data, context) => {
        if (name === engine.EventType.EXIT) {
            loader.dispose();
            resources.release();
            stopEvents();
            return undefined;
        }
        if (context.handled) return undefined;
        if (name !== engine.EventType.JOB_EXCEPTION && name !== engine.EventType.UNHANDLED_REJECTION) return undefined;
        const rejection = name === engine.EventType.UNHANDLED_REJECTION;
        const reason = rejection && Array.isArray(data) ? data[1] : data;
        console.error(formatError(reason, rejection ? 'unhandled promise rejection' : 'unhandled job exception'));
        os.setExitCode(1);
        return !rejection;
    }, PRIORITY_FALLBACK);
    try {
        if (action === 'eval') {
            loader.resolver.entry = toFileUrl(entry);
            await loader.runtime.evaluateSourceEntry(input, toFileUrl(entry), { lang: 'ts', localPath: entry });
        } else {
            const location = await loader.runtime.resolveAsync(entry, joinPaths(cwd(), '<entry>'));
            loader.resolver.entry = location.specPath;
            loader.runtime.setEntry(location);
            await loader.runtime.evaluate(location);
        }
    } catch (error) {
        stopEvents();
        loader.dispose();
        resources.release();
        throw error;
    }
}

async function main(): Promise<void> {
    if (worker.isWorker) {
        const data = worker.workerData;
        if (data === null || typeof data !== 'object' || !('__cts_entry' in data) || typeof data.__cts_entry !== 'string') {
            throw err(ErrorKind.InvalidSpecifier, 'A standalone CTS worker requires a string __cts_entry');
        }
        await run({ action: 'run', input: data.__cts_entry, config: {} });
        return;
    }
    const invocation = parseInvocation(os.args.slice(1));
    if (invocation.action === 'help' || os.args.length === 1) showHelp();
    else if (invocation.action === 'version') console.log(`cts/${version}`);
    else await run(invocation);
}

main().catch(error => fatal(error));
