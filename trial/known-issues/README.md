# Private known issues trial

Keep the seed and any saved output in private storage outside the repository.
The loader refuses seed paths inside the repository, including symlinks to files there.
Every entry is unreviewed and private. Entries are never shown publicly.

From the repository root, use either command with a private file path.

```sh
node scripts/known-issues-trial.mjs --seed /private/path/seed.json registry.json
KNOWN_ISSUES_SEED_FILE=/private/path/seed.json node scripts/known-issues-trial.mjs registry.json
```

The flag takes precedence. Omit the registry argument only if you want the full
validated seed printed to your private terminal. Keep it out of logs.
A package match reports the version range check. A repository alone gives
only a low confidence lead.
