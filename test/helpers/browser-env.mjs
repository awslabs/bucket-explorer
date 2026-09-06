// Minimal browser environment for running the app's ES modules under Node.
//
// The app modules read globals at MODULE SCOPE, so the environment has to be
// installed before they are imported:
//
//   app/s3-service.js  ->  window.AwsSdk (destructured at import time)
//   app/store.js       ->  typeof window !== 'undefined' starts a 1s setInterval
//
// Hence the freshImport() helper below: it installs nothing itself, but it
// cache-busts the module URL so each test can get a module instance with clean
// module-level state (awsState's region/credentials, the store's _activeXxx
// vars) instead of sharing one instance across a whole file.
//
// Three Node-specific gotchas this file handles:
//   1. store.js's 1s clock interval would keep the Node process alive
//      -> setInterval is neutralized by default.
//   2. s3-service.js's retry backoff sleeps for real seconds
//      -> fastTimers() makes setTimeout fire immediately (opt-in per test).
//   3. TransformStream/crypto are native in Node 18+/24, so they are NOT
//      stubbed; the real implementations are used.

let importCounter = 0;

const APP_DIR = new URL('../../app/', import.meta.url);
const ROOT_DIR = new URL('../../', import.meta.url);

// Absolute URL of a file under app/ (e.g. appUrl('store.js')).
export function appUrl(relativePath) {
    return new URL(relativePath, APP_DIR).href;
}

// Absolute URL of a file at the repo root (e.g. rootUrl('oidc-client.js')).
export function rootUrl(relativePath) {
    return new URL(relativePath, ROOT_DIR).href;
}

// Import an app module with a fresh module registry entry, so its module-level
// state does not leak between tests. Always await this AFTER installBrowserEnv().
export function freshImport(relativePath) {
    return import(`${appUrl(relativePath)}?fresh=${++importCounter}`);
}

function createSessionStorage() {
    const map = new Map();
    const storage = {
        // Exposed for assertions: lets a test inspect exactly what was written.
        __map: map,
        // Set to true to simulate storage being unavailable/full.
        failOnSet: false,
        get length() {
            return map.size;
        },
        getItem(key) {
            return map.has(key) ? map.get(key) : null;
        },
        setItem(key, value) {
            if (storage.failOnSet) throw new Error('QuotaExceededError (simulated)');
            map.set(key, String(value));
        },
        removeItem(key) {
            map.delete(key);
        },
        clear() {
            map.clear();
        },
        key(index) {
            return [...map.keys()][index] ?? null;
        },
    };
    return storage;
}

function createDocument() {
    const created = [];
    const body = {
        appendChild(node) {
            (body.children ||= []).push(node);
            return node;
        },
    };
    return {
        __created: created,
        body,
        createElement(tag) {
            const el = {
                tagName: String(tag).toUpperCase(),
                clicked: 0,
                removed: false,
                click() {
                    el.clicked += 1;
                },
                remove() {
                    el.removed = true;
                },
            };
            created.push(el);
            return el;
        },
    };
}

/**
 * Install the fake browser environment onto globalThis.
 *
 * @param {object}  [options]
 * @param {object}  [options.sdk]            value for window.AwsSdk (see createFakeAwsSdk)
 * @param {object}  [options.oidcClient]     value for window.OidcClient
 * @param {object|null} [options.config]     JSON body served for 'config.json';
 *                                           null => 404 (config.json absent)
 * @param {string}  [options.origin]         window.location.origin
 * @param {string}  [options.pathname]       window.location.pathname
 * @param {boolean} [options.fileSystemAccess] define window.showDirectoryPicker
 * @returns {object} env handle (uninstall(), sessionStorage, fetchCalls, ...)
 */
export function installBrowserEnv(options = {}) {
    const {
        sdk = {},
        oidcClient = undefined,
        config = null,
        origin = 'https://explorer.example',
        pathname = '/',
        fileSystemAccess = false,
    } = options;

    const restores = [];
    function setGlobal(key, value) {
        const had = Object.hasOwn(globalThis, key);
        const previous = globalThis[key];
        globalThis[key] = value;
        restores.push(() => {
            if (had) globalThis[key] = previous;
            else delete globalThis[key];
        });
    }

    const sessionStorage = createSessionStorage();
    const document = createDocument();
    const fetchCalls = [];
    const routes = new Map();
    // Mutable so setConfig() can swap the served config.json after install.
    let currentConfig = config;

    // Default fetch: only knows about config.json. Anything else 404s unless a
    // test registers a route, which keeps accidental network assumptions loud.
    async function fetchImpl(url, init) {
        fetchCalls.push({ url: String(url), init });
        const key = String(url);
        if (routes.has(key)) {
            const handler = routes.get(key);
            return typeof handler === 'function' ? handler(init) : handler;
        }
        if (key === 'config.json') {
            if (currentConfig === null || currentConfig === undefined) {
                return { ok: false, status: 404, async json() { throw new Error('no body'); } };
            }
            const body = currentConfig;
            return { ok: true, status: 200, async json() { return body; } };
        }
        return { ok: false, status: 404, async json() { throw new Error(`unrouted fetch: ${key}`); } };
    }

    const window = {
        AwsSdk: sdk,
        location: { origin, pathname, href: `${origin}${pathname}` },
        sessionStorage,
        document,
        fetch: fetchImpl,
        open() {},
    };
    if (oidcClient) window.OidcClient = oidcClient;
    if (fileSystemAccess) window.showDirectoryPicker = async () => ({});

    setGlobal('window', window);
    setGlobal('sessionStorage', sessionStorage);
    setGlobal('document', document);
    setGlobal('fetch', fetchImpl);

    // store.js starts a 1s clock interval at module scope when window exists;
    // left real, it would keep the Node process alive after the tests finish.
    setGlobal('setInterval', () => 0);
    setGlobal('clearInterval', () => {});

    const env = {
        window,
        sessionStorage,
        document,
        fetchCalls,
        get config() {
            return currentConfig;
        },

        // Change what 'config.json' returns (null => absent) before importing
        // the store, or before calling loadOidcConfig() again.
        setConfig(next) {
            currentConfig = next;
        },

        // Register an explicit fetch route (used by streamObjectToWritable tests).
        route(url, responseOrFn) {
            routes.set(String(url), responseOrFn);
        },

        // Make setTimeout fire immediately so retry/backoff paths run instantly.
        // Returns a restore function; also restored by uninstall().
        fastTimers() {
            const realSetTimeout = globalThis.setTimeout;
            globalThis.setTimeout = (fn) => {
                if (typeof fn === 'function') fn();
                return 0;
            };
            const restore = () => {
                globalThis.setTimeout = realSetTimeout;
            };
            restores.push(restore);
            return restore;
        },

        uninstall() {
            while (restores.length > 0) restores.pop()();
        },
    };

    return env;
}
