/** Process-scoped VFS overlay (pack: lazy 0-copy blob views). */

/** Overlay for synthetic localPaths. get/bytecode should prefer 0-copy views. */
export interface VirtualFileStore {
    has(path: string): boolean;
    get(path: string): Uint8Array | undefined;
    /** Optional bytecode view for on-demand deserialize (0-copy). */
    bytecode?(path: string): Uint8Array | undefined;
    clear?(): void;
}

let active: VirtualFileStore | null = null;

export function setActiveFileStore(store: VirtualFileStore | null): void {
    if (active === store) return;
    active?.clear?.();
    active = store;
}

export function getActiveFileStore(): VirtualFileStore | null {
    return active;
}

export function getMemoryFile(path: string): Uint8Array | undefined {
    return active?.get(path);
}
