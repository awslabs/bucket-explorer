// Bundles the AWS SDK v3 surface used by the explorer into a single browser
// script that exposes a global `AwsSdk` namespace, then assembles the four
// runtime files (index.html, explorer.css, explorer.js, vendor/aws-sdk-bundle.js)
// into a clean `dist/` directory ready for deployment to S3.
import { build } from "esbuild";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";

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

const runtimeFiles = [
    ["index.html", "dist/index.html"],
    ["explorer.css", "dist/explorer.css"],
    ["explorer.js", "dist/explorer.js"],
    [bundlePath, "dist/vendor/aws-sdk-bundle.js"],
];

for (const [src, dest] of runtimeFiles) {
    await copyFile(src, dest);
}

console.log(`Wrote dist/ (${runtimeFiles.length} files): upload these to your S3 bucket.`);
