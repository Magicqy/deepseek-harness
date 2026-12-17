# Downstream compatibility

`dsh-compat.json` separates the accepted `range` from the `tested` releases.
DSH includes prereleases: `^0.3.0-rc.2` accepts later 0.3 RCs and 0.3.x, but not
0.4 prereleases. Acceptance is not a guarantee of API compatibility.

The static WTR manifest and the Python-generated preset manifest must use the same
range for `engines.dsh` and lockstep DSH peers. Run with Node, semver and Python 3.10+:

```sh
node --test downstream/dsh-compat.test.mjs
```

The `.github/workflows/downstream-compat.yml` workflow runs the same check. Test a new
Desktop build with both plugins before adding it to `tested`. The fork version must
also be listed. Only change the range after reviewing a new compatibility boundary.
When packaging changes, rebuild and relink the preset: Desktop loads the extracted
package, not the Python source. Existing packages do not need rebuilding for an
in-range upgrade unless the API or preset template changes.
