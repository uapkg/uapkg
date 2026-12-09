---
'@uapkg/cli': patch
'@uapkg/common': patch
'@uapkg/diagnostics': patch
'@uapkg/diagnostics-format': patch
'@uapkg/installer': patch
'@uapkg/integration': patch
'@uapkg/lifecycle': patch
'@uapkg/pack': patch
'@uapkg/package-manifest': patch
---

Write lockfile-sync reports to the active user profile, print the report path on failure, and retain the 100 most recent reports across projects. Store workspace locks and integration recovery records under the Git-ignored `.uapkg/state/` directory.

Keep integration ownership in the shareable `.uapkg/integration-ownership.json` file and lifecycle work directories under `.uapkg/state/`. Extract packages in the system temporary directory and recover interrupted workspace updates using staged files and backups under `.uapkg/state/transactions/`.
