import { clearResolveCache, log } from '../utils';
import { clearPkgCache } from '../resolve/pkg';
import { clearDnsCache } from '@cnojs/http/dns-cache';
import { closeConnectionPools } from '../flow';

export interface Cleanup { (): void }

export class ResourceManager {
    private readonly cleanups: Cleanup[] = [];
    private done = false;

    register(fn: Cleanup): void {
        if (this.done) {
            try { fn(); }
            catch (e) { log.debug('resources', 'late cleanup error', e); }
            return;
        }
        this.cleanups.push(fn);
    }

    /** Release all resources in LIFO order. Idempotent. */
    release(): void {
        if (this.done) return;
        this.done = true;

        let cleanup: Cleanup | undefined;
        while ((cleanup = this.cleanups.pop())) {
            try { cleanup(); }
            catch (e) { log.debug('resources', 'cleanup error', e); }
        }
    }
}

export const resources = new ResourceManager();
resources.register(closeConnectionPools);
resources.register(clearDnsCache);
resources.register(clearPkgCache);
resources.register(clearResolveCache);
