// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Fake AWS SDK shaped like the bundled `window.AwsSdk` global.
//
// app/s3-service.js destructures every AWS namespace it uses from
// window.AwsSdk at module scope:
//
//     const { S3, IAM, STS, LibStorage, S3Presigner, CognitoIdentity } = window.AwsSdk;
//
// That single line is the injection point for the whole test suite: install
// this fake as window.AwsSdk before importing the module and no real network
// call is ever made.
//
// The fake records every command that is sent (name + input + which client),
// records the config each client was constructed with (so tests can assert
// things like requestChecksumCalculation), and lets a test script per-command
// responses -- either a single default or a queue consumed in order.
//
// Scripting a failure: hand it an Error instance (or a function that throws)
// and `send()` rejects with it, which is what the retry/backoff tests need.

// A command is just a record of its name + input; the fake client dispatches
// on the name. Mirrors the real SDK's `new S3.ListObjectsCommand({...})`.
function makeCommand(name) {
    return class FakeCommand {
        constructor(input) {
            this.input = input ?? {};
            this.__command = name;
        }
    };
}

// Marker so a scripted response can also supply HTTP response headers, which
// correctClockSkew() reads via a deserialize middleware.
const HEADERS = Symbol('fake-response-headers');

export function withHeaders(output, headers) {
    return { [HEADERS]: true, output, headers };
}

export function createFakeAwsSdk() {
    const calls = [];
    const presignCalls = [];
    const uploads = [];
    const clientConfigs = { s3: [], iam: [], sts: [], cognitoIdentity: [] };
    const handlers = new Map(); // command name -> { queue: [], fallback }

    function entryFor(name) {
        if (!handlers.has(name)) handlers.set(name, { queue: [], fallback: undefined });
        return handlers.get(name);
    }

    // Resolve the scripted value for a command: queue first, then the default.
    // Functions are invoked with the command input so responses can vary (e.g.
    // paginated listings keyed on ContinuationToken).
    function resolve(name, input) {
        const entry = handlers.get(name);
        let value;
        if (entry && entry.queue.length > 0) {
            value = entry.queue.shift();
        } else if (entry && entry.fallback !== undefined) {
            value = entry.fallback;
        } else {
            value = {};
        }
        if (typeof value === 'function') value = value(input);
        if (value instanceof Error) throw value;
        if (value && value[HEADERS]) {
            return { output: value.output ?? {}, headers: value.headers ?? {} };
        }
        return { output: value ?? {}, headers: {} };
    }

    function makeClient(kind) {
        return class FakeClient {
            constructor(config = {}) {
                clientConfigs[kind].push(config);
                this.config = config;
                this.__middlewares = [];
                // correctClockSkew() calls middlewareStack.add(fn, {step, name}).
                this.middlewareStack = {
                    add: (middleware, options) => {
                        this.__middlewares.push({ middleware, options });
                    },
                };
            }

            async send(command) {
                const name = command.__command;
                calls.push({ client: kind, command: name, input: command.input });

                // Emulate the real stack shape: the terminal handler returns
                // { output, response }, middlewares wrap it, send() returns output.
                const terminal = async () => {
                    const { output, headers } = resolve(name, command.input);
                    return { output, response: { headers } };
                };
                let handler = terminal;
                for (const { middleware } of this.__middlewares) {
                    handler = middleware(handler);
                }
                const result = await handler({ input: command.input });
                return result.output;
            }
        };
    }

    // lib-storage Upload: constructed already-running in the real SDK, so the
    // fake exposes explicit controls (emitProgress/finish/fail) to drive it.
    class FakeUpload {
        constructor({ client, params }) {
            this.client = client;
            this.params = params;
            this.listeners = {};
            this.aborted = false;
            this.promise = new Promise((resolve_, reject_) => {
                this.__resolve = resolve_;
                this.__reject = reject_;
            });
            // Keep Node quiet when a test aborts an upload it never awaited.
            this.promise.catch(() => {});
            uploads.push(this);
        }

        on(event, cb) {
            (this.listeners[event] ||= []).push(cb);
        }

        done() {
            return this.promise;
        }

        abort() {
            this.aborted = true;
            const err = new Error('Upload aborted');
            err.name = 'AbortError';
            this.__reject(err);
        }

        // --- test controls ---
        emitProgress(loaded, total) {
            for (const cb of this.listeners.httpUploadProgress ?? []) cb({ loaded, total });
        }

        finish(output = {}) {
            this.__resolve(output);
        }

        fail(err) {
            this.__reject(err);
        }
    }

    const api = {
        calls,
        presignCalls,
        uploads,
        clientConfigs,

        // Default response for a command (used whenever the queue is empty).
        on(commandName, valueOrFn) {
            entryFor(commandName).fallback = valueOrFn;
            return api;
        },

        // Sequential responses, consumed one per call.
        queue(commandName, values) {
            entryFor(commandName).queue.push(...values);
            return api;
        },

        callsOf(commandName) {
            return calls.filter((c) => c.command === commandName);
        },

        inputsOf(commandName) {
            return api.callsOf(commandName).map((c) => c.input);
        },

        // Overridable presigned-URL generator.
        presignUrl: (command) => `https://presigned.invalid/${encodeURIComponent(command.input?.Key ?? '')}`,

        reset() {
            calls.length = 0;
            presignCalls.length = 0;
            uploads.length = 0;
            handlers.clear();
            for (const key of Object.keys(clientConfigs)) clientConfigs[key].length = 0;
        },
    };

    api.sdk = {
        S3: {
            S3Client: makeClient('s3'),
            ListObjectsCommand: makeCommand('ListObjectsCommand'),
            ListObjectsV2Command: makeCommand('ListObjectsV2Command'),
            HeadBucketCommand: makeCommand('HeadBucketCommand'),
            HeadObjectCommand: makeCommand('HeadObjectCommand'),
            PutObjectCommand: makeCommand('PutObjectCommand'),
            GetObjectCommand: makeCommand('GetObjectCommand'),
            GetBucketPolicyCommand: makeCommand('GetBucketPolicyCommand'),
            GetBucketCorsCommand: makeCommand('GetBucketCorsCommand'),
            GetBucketVersioningCommand: makeCommand('GetBucketVersioningCommand'),
            DeleteObjectsCommand: makeCommand('DeleteObjectsCommand'),
        },
        IAM: {
            IAMClient: makeClient('iam'),
            ListMFADevicesCommand: makeCommand('ListMFADevicesCommand'),
        },
        STS: {
            STSClient: makeClient('sts'),
            GetSessionTokenCommand: makeCommand('GetSessionTokenCommand'),
            AssumeRoleWithWebIdentityCommand: makeCommand('AssumeRoleWithWebIdentityCommand'),
        },
        LibStorage: {
            Upload: FakeUpload,
        },
        S3Presigner: {
            getSignedUrl: async (client, command, options) => {
                presignCalls.push({ command: command.__command, input: command.input, options });
                return api.presignUrl(command, options);
            },
        },
        CognitoIdentity: {
            CognitoIdentityClient: makeClient('cognitoIdentity'),
            GetIdCommand: makeCommand('GetIdCommand'),
            GetCredentialsForIdentityCommand: makeCommand('GetCredentialsForIdentityCommand'),
        },
    };

    return api;
}
