# Factory releases, desktop

The Releases tab: releases, the commits on main, pull requests and workflow runs, side by side instead of stacked.

- Releases are a timeline, newest first: version, commit, status (building, deploying, released, failed) and time. An open release shows its deployments per environment and its workflow runs.
- Commits form a line; the dot is the result of the run on that commit, and the pull request and release built from it sit on the same row.
- Everything here opens GitHub or the task. There is no deploy, retry or rollback in the app, so no such buttons are drawn.
