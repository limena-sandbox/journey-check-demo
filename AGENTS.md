<!-- limena:start (managed by limena; edits inside are replaced on the next install) -->
## Accessibility (limena)

This repository is checked by limena. Program id: `8125a9b7-b221-406d-b025-dba0d585c858` (also in
`.limena/config.json`). The `limena` MCP server is set up in `.mcp.json`;
the first call asks you to sign in.

- **Before you change UI code:** call `journeys_for_changes` with the program
  id and the file paths you plan to change (names only). It returns the user
  journeys and steps your change can affect. Keep those working.
- **When a preview of your change is deployed:** call `check_journeys` with the
  program id, the preview URL and the changed file paths, then
  `get_journey_check` until it finishes. Fix anything it calls broken before
  you ask for review.
- **When the limena check fails on a pull request:** download the
  `limena-journeys` artifact and read `limena-journeys.json`. The check fails
  only on a broken journey or on the seven criteria listed in
  `.github/limena-ci.md`. Fix those; advisory review comments do not block.
- **Looking for something to fix:** `get_fix_first` lists the barriers that stop
  the most journeys. `find_component_file` maps a finding to its source file.

Do not invent accessibility verdicts limena did not give, and do not mark a
journey as clear when limena said it was not checked.
<!-- limena:end -->
