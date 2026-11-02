# Contributing Guidelines

Thank you for your interest in contributing to our project. Whether it's a bug report, new feature, correction, or additional
documentation, we greatly value feedback and contributions from our community.

Please read through this document before submitting any issues or pull requests to ensure we have all the necessary
information to effectively respond to your bug report or contribution.


## Reporting Bugs/Feature Requests

We welcome you to use the issue tracker to report bugs or suggest features.

When filing an issue, please check existing open, or recently closed, issues to make sure somebody else hasn't already
reported the issue. Please try to include as much information as you can. Details like these are incredibly useful:

* A reproducible test case or series of steps
* The version of our code being used
* Any modifications you've made relevant to the bug
* Anything unusual about your environment or deployment

For this project, it also helps to include:

* The browser and its version
* How you signed in (IAM access keys, temporary STS credentials, or OIDC)
* Any errors shown in the browser's developer console

Please remove access keys, session tokens, account IDs and bucket names before posting.


## Contributing via Pull Requests
Contributions via pull requests are much appreciated. Before sending us a pull request, please ensure that:

1. You are working against the latest source on the default branch.
2. You check existing open, and recently merged, pull requests to make sure someone else hasn't addressed the problem already.
3. You open an issue to discuss any significant work - we would hate for your time to be wasted.

To send us a pull request, please:

1. Fork the repository.
2. Modify the source; please focus on the specific change you are contributing. If you also reformat all the code, it will be hard for us to focus on your change.
3. Ensure local tests pass (see [Development](#development) below).
4. Commit to your fork using clear commit messages.
5. Send us a pull request, answering any default questions in the pull request interface.
6. Pay attention to any automated CI failures reported in the pull request, and stay involved in the conversation.

GitHub provides additional document on [forking a repository](https://help.github.com/articles/fork-a-repo/) and
[creating a pull request](https://help.github.com/articles/creating-a-pull-request/).


## Development

You need [Node.js](https://nodejs.org/) `^20.19`, `^22.13` or `>=24`. From the repository root:

```bash
npm install            # once
npm run lint           # ESLint over the whole repository
npm test               # test suite (node --test) + SDK bundle smoke test
npm run test:licenses  # THIRD-PARTY-LICENSES is in sync with its generator
npm run build          # refresh vendor/ and assemble dist/
```

Please keep these in mind:

* `dist/` is committed so the app can be deployed without a build. Run `npm run build` after changing any source file
  and commit the updated `dist/` together with your change.
* Everything the browser loads is served from the app's own origin. Please don't add CDN links or other external
  runtime dependencies.
* To bump a vendored library (Vue, Bootstrap, Font Awesome), change its version in both `package.json` and
  `vendored-libs.mjs`, run `npm install && npm run build`, then regenerate the root license file with
  `node scripts/generate-third-party-licenses.mjs --write THIRD-PARTY-LICENSES`.
* New source files carry the same copyright and `SPDX-License-Identifier: Apache-2.0` header as the existing ones.
* Add or update tests under `test/` for changes in behaviour.


## Finding contributions to work on
Looking at the existing issues is a great way to find something to contribute on. As our projects, by default, use the
default issue labels (enhancement/bug/duplicate/help wanted/invalid/question/wontfix), looking at any 'help wanted'
issues is a great place to start.


## Code of Conduct
This project has adopted the [Amazon Open Source Code of Conduct](https://aws.github.io/code-of-conduct).
For more information see the [Code of Conduct FAQ](https://aws.github.io/code-of-conduct-faq) or contact
opensource-codeofconduct@amazon.com with any additional questions or comments.


## Security issue notifications
If you discover a potential security issue in this project we ask that you notify AWS/Amazon Security via our
[vulnerability reporting page](https://aws.amazon.com/security/vulnerability-reporting/). Please do **not** create a
public GitHub issue. See also [SECURITY.md](SECURITY.md).


## Licensing

See the [LICENSE](LICENSE) file for our project's licensing. We will ask you to confirm the licensing of your contribution.
