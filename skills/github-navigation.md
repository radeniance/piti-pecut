---
name: GitHub Fast Navigation
triggers: github, repo, repository, repositori, pull request, pr, issue, commit, radeniance
---
# Playbook: GitHub Navigation & Repo Lookup
- When Bos asks to open someone's public GitHub repository (e.g. "buka repo Zalfaarel Juara"), DO NOT open github.com and click the search box slowly with SkyDive. Instead, immediately use `google_search` to find the exact `https://github.com/<owner>/<repo>` URL and call `open_url` (1 second, zero vision cost).
- Bos's own GitHub profile is `https://github.com/radeniance`.
- When SkyDive IS already inside an open GitHub browser tab: press hotkey `/` to immediately focus GitHub's global search bar instead of hunting tiny icons, type the query, and press `enter`.
