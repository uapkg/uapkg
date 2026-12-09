# Author credits in Changesets release notes

`@changesets/changelog-github` adds a “Thanks” credit to changelog entries.
`MaximDevoir` is uapkg’s maintainer, so repeating that credit on routine releases
makes it harder to spot contributions from others. This patch omits that one
handle from the credit and keeps the commit and pull request links.

## When upgrading Changesets

If the new version supports excluding individual authors, use that option and
retire the patch. Otherwise, reapply the filter where the formatter assembles
the author credit. Version 0.6.0 ships `src/index.ts` and compiled CommonJS and
ES module bundles in `dist/`, so the patch updates all three. The patch path is
registered in [pnpm-workspace.yaml](../../pnpm-workspace.yaml).

Check both authors reported by GitHub and explicit `author:` lines in a changeset.
A maintainer-only entry should keep its commit or PR links and omit the entire
“Thanks” phrase. A mixed-author entry should thank every other contributor.
Match the full GitHub handle case-insensitively so a name like `MaximDevoir2`
still receives credit.
