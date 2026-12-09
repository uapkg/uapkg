# Changesets release notes

`@changesets/changelog-github` adds a “Thanks” credit to changelog entries.
`MaximDevoir` is uapkg’s maintainer, so repeating that credit on routine releases
makes it harder to spot contributions from others. This patch omits that one
handle from the credit and keeps the commit and pull request links.

The formatter also lists dependency version bumps. Because the `@uapkg/`
packages are versioned together, a single change can produce a long list of
internal bumps. The patch filters that scope from “Updated dependencies”.
Packages outside the scope keep their original order and formatting. When all
entries are internal, the formatter omits the whole dependency list. When entries
remain, the label includes bracketed commit links only if there are links to show.

## When upgrading Changesets

Check whether upstream can now filter author credits or dependency updates.
Use the upstream options where available and reapply any remaining behavior in
`getReleaseLine` or `getDependencyReleaseLine`. Version 0.6.0 ships `src/index.ts`
and compiled CommonJS and ES module bundles in `dist/`, so the patch updates all
three. The patch path is registered in [pnpm-workspace.yaml](../../pnpm-workspace.yaml).

Check both authors reported by GitHub and explicit `author:` lines in a changeset.
A maintainer-only entry should keep its commit or PR links and omit the entire
“Thanks” phrase. A mixed-author entry should thank every other contributor.
Match the full GitHub handle case-insensitively so a name like `MaximDevoir2`
still receives credit.
