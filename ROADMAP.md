# drive2git roadmap

<!-- status:start -->
## Current status

Last reviewed: 2026-12-23. This section lists the open issues and pull requests on that date, so you can see what is known, what is being worked on and where help is welcome. The issue tracker is always more current: [open issues](https://github.com/javadzareei/drive2git/issues), [good first issues](https://github.com/javadzareei/drive2git/issues?q=is%3Aopen+is%3Aissue+label%3A%22good+first+issue%22), [help wanted](https://github.com/javadzareei/drive2git/issues?q=is%3Aopen+is%3Aissue+label%3A%22help+wanted%22).

### In progress

Pull requests under review or being revised:

- [#4](https://github.com/javadzareei/drive2git/pull/4) Ignore common local files
- [#25](https://github.com/javadzareei/drive2git/pull/25) Ci/update actions
- [#38](https://github.com/javadzareei/drive2git/pull/38) fix: neutralize remote images in rendered Markdown

### Known problems

Confirmed bugs. A fix is welcome for any of them; comment on the issue first so two people do not do the same work.

- [#15](https://github.com/javadzareei/drive2git/issues/15) Rendered chat Markdown can load remote images (help wanted, good first issue) - pull request #38 open

### Good first issues

Small, self-contained tasks with acceptance criteria, suitable for a first contribution.

- [#3](https://github.com/javadzareei/drive2git/issues/3) Add a .gitignore - pull request #4 open
- [#20](https://github.com/javadzareei/drive2git/issues/20) Move CI off GitHub Actions that target the deprecated Node.js 20 (help wanted) - pull request #25 open

### Other planned improvements

Accepted ideas and maintenance work that is not scheduled yet.

- [#7](https://github.com/javadzareei/drive2git/issues/7) ensureBranch_ makes 2-3 GitHub calls on every run

<!-- status:end -->

## Good first issues

### Document and test retention and rename semantics

Extend the offline tests to verify that existing GitHub copies and history survive a Drive trash, move, or delete.
Keep the README retention guarantees in sync with those tests and the existing atomic rename coverage.
