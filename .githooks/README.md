# Local feedback

Install Bun 1.5.0 and the repository Node version. Run npm ci at the root and inside finnor-os. Start Docker for backend checks. Enable these hooks per clone with `git config --local core.hooksPath .githooks` after reviewing them.

Pre-commit validates staged JS/TS contents and never stages changes. Pre-push requires a clean checkout and current origin/main. Only a single test edit can narrow discovery. Source changes check both workspaces. Backend runs use disposable containers. Any listed external suites still require separate qualification. Local feedback cannot authorize a merge.
