# Building your own distribution

Periscope is one codebase. If you want to ship it with your own names,
defaults or docs (for a team or a company), build a **distribution** from it
instead of forking, so updates keep flowing.

A distribution is a directory with:

- `flavor.json`
  - `remove`: globs of files this repo has that your distribution should not ship
    (for example chat backends in `native-host/backends/` or MCP client
    registrars in `scripts/clients/` you do not want).
  - `manifest`: fields merged into `extension/manifest.json` (name, description).
  - `forbidden`: regexes that must never appear in the output, with narrow
    `allow` exceptions. The build fails if one shows up.
- `overlay/`: files that replace or add to this repo's files, typically
  `extension/brand.json` (display names, which chat CLIs and MCP clients to
  offer), `README.md` and docs.

Keep it outside this repo, next to it: `../periscope-flavors/<name>/`, or set
`PERISCOPE_FLAVORS` to the parent directory.

```bash
node scripts/flavor.mjs build <name> --out ../my-periscope   # write it into a git checkout
node scripts/flavor.mjs scan  <name> --dir ../my-periscope   # check for forbidden words
node scripts/flavor.mjs import <name> --from ../my-periscope # bring core fixes made there back here
```

## Rules that keep this working

1. Core code is brand-neutral. Names come from `extension/brand.json`.
2. Anything a distribution may want to drop is a plugin file: one per chat CLI
   in `native-host/backends/`, one per MCP client in `scripts/clients/`. Core
   code must work with any subset of them present.
3. `build` overwrites the target checkout, so make changes here (or in the
   overlay), never directly in the output. If someone else changes core files
   in the output repo, `import` them back first.
4. Each repo keeps its own history. Test the output (`cd tests && npm test &&
   npm run e2e`) before you commit it.
