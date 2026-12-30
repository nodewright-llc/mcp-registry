# Private known issues trial

Keep the seed, SQLite file, and any saved output in private storage outside the repository.
The loader refuses seed and SQLite paths inside the repository, including symlinks to files there.
Every entry is unreviewed and private. Entries are never shown publicly.

From the repository root, use one command with a private file path.

```sh
node scripts/known-issues-trial.mjs --seed /private/path/seed.json registry.json
node scripts/known-issues-trial.mjs --sqlite /private/path/trial.sqlite registry.json
KNOWN_ISSUES_SEED_FILE=/private/path/seed.json node scripts/known-issues-trial.mjs registry.json
```

The seed flag overrides the environment variable. For SQLite, unset the seed variable.
SQLite opens read-only. A missing known_issues_private table returns table_missing and exits successfully. Omit the registry argument only if you want the full
validated seed printed to your private terminal. Keep it out of logs.
A package match reports the version range check. A repository alone gives
only a low confidence lead.
