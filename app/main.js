// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Vue app entry point. Loads OIDC config (if present), then mounts the root
// component. The AWS SDK (window.AwsSdk) and OIDC client (window.OidcClient)
// are loaded as classic globals before this runs.

import { createApp } from 'vue';
import App from './App.js';
import { loadOidcConfig } from './store.js';

await loadOidcConfig();

createApp(App).mount('#app');
