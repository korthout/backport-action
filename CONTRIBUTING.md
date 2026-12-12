# Contributing to backport action

I welcome contributions for feature requests and bug reports, as well as for docs and code changes.

## Feature requests and bug reports

If you would want to see something added or changed, or encountered a bug.
Please open an [issue on GitHub](https://github.com/korthout/backport-action/issues).

To report a security vulnerability, don't open an issue; follow the [security policy](SECURITY.md) instead.

## Docs changes

Saw a typo or want to make other changes to the [README](https://korthout.github.io/backport-action/blob/main/README.md)?
Feel free to open a pull request with your changes.
Follow the [documentation conventions](docs/DOCUMENTING.md).

## Code changes

I welcome code changes.
Looking for something to work on? The pinned [roadmap](https://github.com/korthout/backport-action/issues/863) lists what's planned, and every issue on it is open to contributions.
Before writing a pull request for a feature or a behavior change, agree on the design (interface and behavior) with the maintainer in its issue.
When your change touches `README.md` or `action.yml`, follow the [documentation conventions](docs/DOCUMENTING.md).

### Build from source

Install the dependencies.

```
npm install
```

Apply the automatic formatting to the source code.

```
npm run format
```

Build and package the action for distribution.

```
npm run build && npm run package
```

### Testing

Run all tests.

```
npm test
```

Run all tests with verbose reporter output (individual test names).

```
npm run test-verbose
```

For guidance on writing tests — where to add them, which helpers to use, and testing conventions — see [TESTING.md](docs/TESTING.md).

Shorthand for format, build, package and test.

```
npm run all
```

This action can also be tested end-to-end using [korthout/backport-action-test](https://github.com/korthout/backport-action-test).

### Commit messages

Explain in each commit message why the change is needed, not only what it changes.
Future readers of the history rely on that reason to understand the change.

### CI Design

For details on why `dist/` is not committed in PRs and how the CI workflows interact, see [CI.md](docs/CI.md).

### Merging

This repository uses [Mergify](https://mergify.com) to manage a merge queue.
PRs are merged through the queue to ensure they are tested against the latest `main` branch before merging.

To add a PR to the merge queue, comment `@mergifyio queue` on the PR.
Renovate patch updates are automatically queued when CI passes.

PRs should not include changes to `dist/` — it is rebuilt automatically after merge by the Publish workflow.
It's fine to temporarily commit `dist/` for testing purposes, but those changes should be removed before merging.
See [CI.md](docs/CI.md) for details.

### Branches and backports

`main` develops the newest major. Once `release-vN` has been cut, `main` develops vN+1, and after vN+1 is released, `release-vN` holds the previous major.

- Until vN+1 is released, a change that should also ship in vN (fixes, non-breaking additions, dependency and security updates) gets the `backport release-vN` label. When the pull request is merged to `main`, this action backports it to `release-vN`.
- Once vN+1 is released, `release-vN` holds the previous major. A fix gets the `backport release-vN` label only when the maintainer decides to port it, such as a bug fix a user asked for on vN, or a security fix. Workflow and tooling changes get it only when a port needs them. See [ADR-0001](docs/adr/0001-compatibility-and-releases.md).
- A breaking change gets the `breaking` label and waits for the next major. It merges to `main` without a `backport` label, and only once `main` develops that major, after `release-vN` is cut. See [ADR-0001](docs/adr/0001-compatibility-and-releases.md).

### Releases

The distribution is hosted in this repository under `dist`.
Simply build and package the distribution and commit the changes to publish a new snapshot version.

To release a version, run the [Release](https://github.com/korthout/backport-action/actions/workflows/release.yml) workflow from the branch that should be released. Releases of the major on `release-vN` run from that branch, releases of the major on `main` from `main`.
This sets the release version and tags the release commit.
It also creates/moves the major and minor tags (e.g. `v1` and `v1.2`) to the latest corresponding release as [officially recommended](https://github.com/actions/toolkit/blob/master/docs/action-versioning.md).

Then draft the release notes with the [release-notes](.claude/skills/release-notes/SKILL.md) skill. It credits each change to its original pull request and author instead of the backport pull request, and creates a draft release to edit and publish.

For a new major, see [Major releases](docs/MAJOR-RELEASE.md).
