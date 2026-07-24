// Bundles the AWS SDK v3 surface used by the explorer into a single browser
// script that exposes a global `AwsSdk` namespace, then assembles the
// runtime files (index.html, explorer.css, the Vue app under app/,
// callback.html, oidc-client.js, optional config.json, and
// vendor/aws-sdk-bundle.js) into a clean `dist/` directory ready for
// deployment to S3.
import { build } from "esbuild";
import { access, copyFile, cp, mkdir, rm, stat } from "node:fs/promises";
import { OPTIONAL_LIBS, updateFile as updateThirdPartyNotices, stripMarkersInFile } from "./scripts/generate-third-party-licenses.mjs";

await mkdir("vendor", { recursive: true });

const bundlePath = "vendor/aws-sdk-bundle.js";

await build({
    entryPoints: ["src/aws-sdk-entry.js"],
    bundle: true,
    format: "iife",
    globalName: "AwsSdk",
    target: ["es2020"],
    minify: true,
    sourcemap: false,
    legalComments: "none",
    outfile: bundlePath,
    define: {
        "process.env.NODE_ENV": "\"production\""
    },
    banner: {
        js: "/* AWS SDK for JavaScript v3 (S3, IAM, STS, lib-storage, s3-request-presigner) - bundled for browser. See package.json for versions. */"
    }
});

const { size } = await stat(bundlePath);
console.log(`Built ${bundlePath} (${(size / 1024).toFixed(1)} KB)`);

// Assemble the deployable artifact. Anything not in this list is build/dev
// tooling and is not needed at runtime.
await rm("dist", { recursive: true, force: true });
await mkdir("dist/vendor", { recursive: true });

const requiredFiles = [
    ["index.html", "dist/index.html"],
    ["explorer.css", "dist/explorer.css"],
    ["oidc-client.js", "dist/oidc-client.js"],
    ["callback.html", "dist/callback.html"],
    [bundlePath, "dist/vendor/aws-sdk-bundle.js"],
    // Third-party notices ship next to the code they cover.
    ["THIRD-PARTY-LICENSES", "dist/THIRD-PARTY-LICENSES"],
];

for (const [src, dest] of requiredFiles) {
    await copyFile(src, dest);
}

// Regenerate the optional-library notices in the shipped file so they match
// what THIS build actually distributes. Today Vue/Bootstrap/Font Awesome are
// all CDN-loaded, so OPTIONAL_LIBS keeps them in "cdn" mode and this is a no-op
// relative to the committed file. When the CDN/bundle toggle is implemented,
// derive each library's mode from the deploy config here (and bundle/copy the
// corresponding assets in the block above); a "bundle" entry then embeds that
// library's license text, read from node_modules, into Section 2.
updateThirdPartyNotices("dist/THIRD-PARTY-LICENSES", OPTIONAL_LIBS);
// The shipped notices don't need the generator's internal anchors; strip them
// so dist/THIRD-PARTY-LICENSES reads cleanly. The committed source keeps its
// markers so it can still be regenerated in place.
stripMarkersInFile("dist/THIRD-PARTY-LICENSES");

// The Vue app source (ES modules, no build step) is copied as-is.
await cp("app", "dist/app", { recursive: true });

// config.json is optional; when present it enables the Sign-in-with-OIDC
// option. Deployers ship their own; we never commit one.
try {
    await access("config.json");
    await copyFile("config.json", "dist/config.json");
    console.log("Included config.json (OIDC will be enabled).");
} catch {
    console.log("No config.json present (OIDC will be disabled in dist).");
}

console.log(`Wrote dist/ (${requiredFiles.length} files + app/): upload these to your S3 bucket.`);
