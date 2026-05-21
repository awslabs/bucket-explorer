// Bundles the AWS SDK v3 surface used by the explorer into a single browser
// script that exposes a global `AwsSdk` namespace. Keeps the "drop the static
// files into an S3 bucket" workflow intact for end users.
import { build } from "esbuild";
import { mkdir, stat } from "node:fs/promises";

await mkdir("vendor", { recursive: true });

const outfile = "vendor/aws-sdk-bundle.js";

await build({
    entryPoints: ["src/aws-sdk-entry.js"],
    bundle: true,
    format: "iife",
    globalName: "AwsSdk",
    target: ["es2020"],
    minify: true,
    sourcemap: false,
    legalComments: "none",
    outfile,
    define: {
        "process.env.NODE_ENV": "\"production\""
    },
    banner: {
        js: "/* AWS SDK for JavaScript v3 (S3, IAM, STS, lib-storage, s3-request-presigner) - bundled for browser. See package.json for versions. */"
    }
});

const { size } = await stat(outfile);
console.log(`Built ${outfile} (${(size / 1024).toFixed(1)} KB)`);
