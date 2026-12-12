import { fmtBytes } from './misc';
import { readEnv } from './env';

const os = import.meta.use('os');
const engine = import.meta.use('engine');
const fs = import.meta.use('fs');
const { setInterval, clearInterval } = import.meta.use('timers');

const C = {
    dim:    (s: string) => isatty ? `\x1b[2m${s}\x1b[0m`  : s,
    bold:   (s: string) => isatty ? `\x1b[1m${s}\x1b[0m`  : s,
    green:  (s: string) => isatty ? `\x1b[32m${s}\x1b[0m` : s,
    yellow: (s: string) => isatty ? `\x1b[33m${s}\x1b[0m` : s,
    cyan:   (s: string) => isatty ? `\x1b[36m${s}\x1b[0m` : s,
    red:    (s: string) => isatty ? `\x1b[31m${s}\x1b[0m` : s,
    blue:   (s: string) => isatty ? `\x1b[34m${s}\x1b[0m` : s,
};

export const isatty = (() => {
    try {
        return os.guessHandle(os.STDOUT_FILENO) === 'tty';
    } catch {
        return false;
    }
})();
let termWidth = (() => {
    const cols = Number(readEnv('COLUMNS') ?? '');
    return Number.isFinite(cols) && cols > 20 ? cols : 80;
})();

function write(s: string): void {
    fs.write(os.STDOUT_FILENO, engine.encodeString(s));
}

const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const PAINT_MS = 200;

/**
 * TTY progress for precache/pack. Callers only mutate state; the class owns all
 * paints via a private setInterval. Long sync work must yield elsewhere
 * (`yieldEventLoop`) so that timer can fire — yielding is not a progress API.
 */
interface DownloadItem {
    label: string;
    total: number;
    done: number;
    finished: boolean;
    downloaded: boolean;
    retainFinished: boolean;
    error?: string;
    detail?: string;
    startedMs: number;
}

export class PrecacheProgress {
    private resolved    = 0;
    private downloaded  = 0;
    private linked      = 0;
    private linkTotal   = 0;
    private compiled    = 0;
    private compileTotal = 0;

    private items  = new Map<string, DownloadItem>();
    private retainedFinished: DownloadItem[] = [];
    private lastFinished: DownloadItem | null = null;

    private lastBytes    = 0;
    private lastBytesMs  = Date.now();
    private speed        = 0;

    private tick  = 0;
    private timer: ReturnType<typeof setInterval> | null = null;
    private stopped = false;
    private drawn = 0;
    private startMs = Date.now();
    private activity: string | null = null;

    readonly maxLines: number;
    private readonly title: string;
    private readonly printTaskDetails: boolean;

    constructor(maxLines = 5, title = 'Precaching', printTaskDetails = false) {
        this.maxLines = maxLines;
        this.title = title;
        this.printTaskDetails = printTaskDetails;
        this.ensureTimer();
    }

    // ---- State only (never paints) ----

    bumpResolved(n = 1): void {
        this.resolved += n;
        this.ensureTimer();
    }

    setActivity(label: string | null): void {
        this.activity = label ? short(label) : null;
        this.ensureTimer();
    }

    startResolve(spec: string): void {
        this.startTask(spec, `resolve ${short(spec)}`);
    }

    startTask(key: string, label: string, retainFinished = false): void {
        this.addItem(key, label, 0, false, retainFinished);
    }

    onDownloadProgress(spec: string): (now: number, total: number) => void {
        return (now: number, total: number) => {
            const item = this.items.get(spec);
            if (!item) {
                this.addItem(spec, `fetch ${short(spec)}`, total, true);
            } else {
                item.label = `fetch ${short(spec)}`;
                item.downloaded = true;
            }
            this.updateItem(spec, now, total);
            this.ensureTimer();
        };
    }

    finishTask(key: string, error?: string, detail?: string): void {
        const item = this.items.get(key);
        if (!item || item.finished) return;
        item.finished = true;
        item.error = error;
        item.detail = detail;
        if (!isatty && this.printTaskDetails && detail !== undefined) {
            const label = formatFinishedItem(item.label, detail, termWidth - 4);
            write(`${error === undefined ? '✓' : '✗'} ${label}${error === undefined ? '' : ` ${error}`}\n`);
        }
        if (item.downloaded) this.downloaded++;
        if (item.retainFinished) {
            this.retainedFinished.push(item);
            if (this.retainedFinished.length > this.maxLines) this.retainedFinished.shift();
        } else {
            this.lastFinished = item;
        }
        this.items.delete(key);
        if (isatty && this.printTaskDetails && detail !== undefined) this.render();
        this.ensureTimer();
    }

    collapseRetained(label: string, detail: string): void {
        if (this.retainedFinished.length === 0) return;
        this.retainedFinished = [{
            label,
            total: 0,
            done: 0,
            finished: true,
            downloaded: false,
            retainFinished: true,
            detail,
            startedMs: Date.now(),
        }];
        if (isatty) this.render();
    }

    setLinkProgress(done: number, total: number): void {
        this.linked = done;
        this.linkTotal = total;
        this.ensureTimer();
    }

    setCompileProgress(done: number, total: number): void {
        this.compiled = done;
        this.compileTotal = total;
        this.ensureTimer();
    }

    // ---- Lifecycle (may clear the TTY region) ----

    /** Hide spinner; later mutations re-arm the paint timer. */
    pause(): void {
        if (this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (isatty && this.drawn) this.clearLines(this.drawn);
        this.drawn = 0;
        // Drop scan/download rows so the next phase does not show stale ✓ lines.
        this.items.clear();
        this.retainedFinished = [];
        this.lastFinished = null;
        this.activity = null;
    }

    /** Terminal shutdown: no further paints. */
    stop(): void {
        this.stopped = true;
        this.pause();
    }

    /** Temporarily clear the spinner region so log lines can print. */
    clearForOutput(): void {
        if (isatty && this.drawn) this.clearLines(this.drawn);
        this.drawn = 0;
    }

    // ---- Internals ----

    private ensureTimer(): void {
        if (this.stopped || !isatty || this.timer !== null) return;
        this.timer = setInterval(() => this.render(), PAINT_MS);
    }

    private addItem(key: string, label: string, totalBytes: number, downloaded: boolean, retainFinished = false): void {
        if (this.items.has(key)) return;
        this.items.set(key, {
            label,
            total: totalBytes,
            done: 0,
            finished: false,
            downloaded,
            retainFinished,
            startedMs: Date.now(),
        });
        this.ensureTimer();
    }

    private updateItem(key: string, done: number, total: number): void {
        const item = this.items.get(key);
        if (!item || item.finished) return;
        item.done = done;
        if (total) item.total = total;
        const now = Date.now();
        const dt = now - this.lastBytesMs;
        if (dt > 500) {
            let allDone = 0;
            for (const v of this.items.values()) if (!v.finished) allDone += v.done;
            this.speed = Math.max(0, (allDone - this.lastBytes) / (dt / 1000));
            this.lastBytes = allDone;
            this.lastBytesMs = now;
        }
    }

    private clearLines(n: number): void {
        for (let i = 0; i < n; i++) write('\x1b[1A\x1b[2K');
    }

    private render(): void {
        if (!isatty || this.stopped) return;
        const now = Date.now();
        this.tick = (this.tick + 1) % SPIN.length;
        const spin = SPIN[this.tick] ?? SPIN[0] ?? '';

        const elapsed = (now - this.startMs) / 1000;
        const elapsedStr = elapsed < 10 ? elapsed.toFixed(1) : String(Math.floor(elapsed));

        const parts: string[] = [];
        parts.push(`${C.cyan('resolved')} ${C.bold(String(this.resolved))}`);
        if (this.downloaded > 0)
            parts.push(`${C.yellow('downloaded')} ${C.bold(String(this.downloaded))}`);
        if (this.linkTotal > 0)
            parts.push(`${C.green('linked')} ${C.bold(`${this.linked}/${this.linkTotal}`)}`);
        if (this.compileTotal > 0)
            parts.push(`${C.blue('compiled')} ${C.bold(`${this.compiled}/${this.compileTotal}`)}`);
        if (this.speed > 1024)
            parts.push(C.dim(`${fmtBytes(this.speed)}/s`));

        const lines = [`${spin} ${C.bold(this.title)}: ${parts.join(', ')} ${C.dim(`${elapsedStr}s`)}`];

        if (this.activity) {
            lines.push(`  ${C.cyan(spin)} ${truncate(this.activity, termWidth - 8)}`);
        }

        const active: Array<{ item: DownloadItem; age: number }> = [];
        for (const item of this.items.values()) {
            if (item.finished) continue;
            active.push({ item, age: now - item.startedMs });
        }
        active.sort((a, b) => b.age - a.age);

        const room = Math.max(0, this.maxLines
            - (this.activity ? 1 : 0)
            - (this.lastFinished ? 1 : 0)
            - this.retainedFinished.length);
        for (let i = 0; i < active.length && i < room; i++) {
            const { item, age } = active[i]!;
            const ageStr = age >= 2000 ? C.yellow(` ${Math.floor(age / 1000)}s`) : '';
            const lbl = truncate(item.label, termWidth - 36);
            const bar = item.total ? renderBar(item.done, item.total, 12) : '';
            const pct = item.total ? ` ${Math.floor(item.done / item.total * 100)}%` : '';
            const size = item.downloaded ? ` ${C.dim(fmtBytes(item.done))}` : '';
            lines.push(`  ${C.cyan(spin)} ${lbl}${ageStr} ${C.green(bar)}${pct}${size}`);
        }
        if (this.lastFinished) {
            const item = this.lastFinished;
            if (lines.length <= this.maxLines) {
                const lbl = formatFinishedItem(item.label, item.detail, termWidth - 4);
                if (item.error !== undefined) lines.push(`  ${C.red('✗')} ${lbl} ${C.red(item.error)}`);
                else lines.push(`  ${C.green('✓')} ${lbl} ${item.total ? C.dim(fmtBytes(item.total)) : ''}`);
            }
        }
        for (const item of this.retainedFinished) {
            if (lines.length > this.maxLines) break;
            const lbl = formatFinishedItem(item.label, item.detail, termWidth - 4);
            if (item.error !== undefined) lines.push(`  ${C.red('✗')} ${lbl} ${C.red(item.error)}`);
            else lines.push(`  ${C.green('✓')} ${lbl} ${item.total ? C.dim(fmtBytes(item.total)) : ''}`);
        }

        if (this.drawn) this.clearLines(this.drawn);
        write(lines.join('\n') + '\n');
        this.drawn = lines.length;
    }
}

function renderBar(done: number, total: number, width: number): string {
    const filled = Math.floor(Math.min(1, done / total) * width);
    return '[' + '█'.repeat(filled) + '░'.repeat(width - filled) + ']';
}

function truncate(s: string, max: number): string {
    return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

function truncateMiddle(s: string, max: number): string {
    if (s.length <= max) return s;
    const side = Math.floor((max - 1) / 2);
    return `${s.slice(0, side)}…${s.slice(-(max - side - 1))}`;
}

function formatFinishedItem(label: string, detail: string | undefined, max: number): string {
    if (detail === undefined) return truncate(label, max);
    const arrow = detail.indexOf(' → ');
    if (arrow < 0) return truncateMiddle(`${label} · ${detail}`, max);
    const prefix = `${label} · ${detail.slice(0, arrow)}`;
    const path = detail.slice(arrow + 3);
    const pathWidth = max - prefix.length - 3;
    if (pathWidth < 2) return truncate(prefix, max);
    return `${prefix} → ${truncateMiddle(path, pathWidth)}`;
}

function short(s: string): string {
    return s.length <= 55 ? s : '…' + s.slice(-54);
}
