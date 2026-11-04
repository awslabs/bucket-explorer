// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Entry point: theme, config.json, persisted session, then mount. window.AwsSdk
// and window.OidcClient are classic globals loaded before this module.

import { createApp } from 'vue';
import App from './App.js';
import { loadOidcConfig, restoreSession } from './store.js';
import { initTheme } from './theme.js';

initTheme(); // first, so the page is themed while the loads below are in flight

await loadOidcConfig();
await restoreSession();

createApp(App).mount('#app');
