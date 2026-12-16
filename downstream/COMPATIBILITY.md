# Downstream compatibility

`dsh-compat.json` lists the DSH versions the downstream plugins have been verified against.
The fork's own `package.json` version must be listed after its tests pass.

Every downstream package manifest with `engines.dsh` must accept that version. Run:

```sh
node --test downstream/dsh-compat.test.mjs
```

The `.github/workflows/downstream-compat.yml` workflow runs the same check. When moving
the fork to a new DSH version, add the version to `dsh-compat.json` and update each
plugin's `engines.dsh` only after the plugin tests pass.
