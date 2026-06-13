// Copyright 2025 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Vue app entry point. Loads OIDC config (if present), then mounts the root
// component. The AWS SDK (window.AwsSdk), OIDC client (window.OidcClient),
// and moment (window.moment) are loaded as classic globals before this runs.

import { createApp } from 'vue';
import App from './App.js';
import { loadOidcConfig } from './store.js';

await loadOidcConfig();

createApp(App).mount('#app');
