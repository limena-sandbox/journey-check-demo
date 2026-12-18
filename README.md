# journey-check-demo

A small static service, "Apply for a residential parking permit" for the
invented Riverbend County, used to test limena's journey check end to end.

The journey has four steps: `/` → `/apply/` → `/review/` → `/done/`.
Netlify publishes `site/` to production on `main` and to
`deploy-preview-<PR>--<site>.netlify.app` for each pull request.

The site is public on purpose: everything in it is invented.
