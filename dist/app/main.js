// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Vue app entry point. Loads OIDC config (if present), restores any persisted
// session (when "persist-session" is enabled in config) so a page reload skips
// re-authentication, then mounts the root component. The AWS SDK
// (window.AwsSdk) and OIDC client (window.OidcClient) are loaded as classic
// globals before this runs.

import { createApp } from 'vue';
import App from './App.js';
import { loadOidcConfig, restoreSession } from './store.js';
import { initTheme } from './theme.js';

// First, so the page is already in the remembered theme while the config and
// session loads below are in flight.
initTheme();

await loadOidcConfig();
await restoreSession();

createApp(App).mount('#app');
