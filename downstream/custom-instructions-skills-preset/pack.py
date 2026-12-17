"""Package the fork's two built loaders and a Standard-derived preset for DSH Desktop."""

import argparse
import gzip
import io
import json
from pathlib import Path
import re
import tarfile

ROOT = Path(__file__).resolve().parents[2]
NAME = "custom-instructions-skills-preset"
PRESET_ID = "custom-instructions-skills"
INSTRUCTIONS = ROOT / "packages/context/agent-instructions"
SKILLS = ROOT / "packages/skill/skill-filesystem"
WEB = ROOT / "packages/bundle/web-app"


def manifest(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def replace_once(text: str, old: str, new: str) -> str:
    if text.count(old) != 1:
        raise ValueError(f"Standard preset changed; review expected block: {old!r}")
    return text.replace(old, new, 1)


def preset_patch() -> bytes:
    # Retain Loader expressions (!!js) and every unrelated Standard plugin verbatim.
    source = (WEB / "presets/standard.patch.yml").read_text(encoding="utf-8")
    text = source[source.index("- insert:"):]
    text = replace_once(text, "- id: preset-standard\n", f"- id: preset-{PRESET_ID}\n")
    text = replace_once(
        text, "        id: standard\n        order: 1\n",
        f"        id: {PRESET_ID}\n        name: 个人配置\n"
        "        description: 使用项目内 custom-profile 加载个人指令和技能\n        order: 5\n",
    )
    text = replace_once(
        text,
        "          - id: agent-instructions\n"
        "            name: '@deepseek-ai/dsh-agent-instructions'\n"
        "            config:\n"
        "              maxBytes: 65536\n",
        "          - id: agent-instructions\n"
        f"            name: {NAME}/agent-instructions\n"
        "            config:\n"
        "              maxBytes: 65536\n"
        "              instructionFileCandidates: []\n"
        "              localInstructionFileCandidates: []\n"
        "              projectInstructionFiles:\n"
        "                - .agents/custom-profile/INSTRUCTIONS.md\n",
    )
    text = replace_once(
        text,
        "          - id: skill-filesystem\n"
        "            name: '@deepseek-ai/dsh-skill-filesystem'\n"
        "            config:\n"
        "              customSkillDirs:\n"
        "                - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')\n",
        "          - id: skill-filesystem\n"
        f"            name: {NAME}/skill-filesystem\n"
        "            config:\n"
        "              includeProjectDefaults: false\n"
        "              includeUserDefaults: true\n"
        "              projectSkillDirs:\n"
        "                - .agents/custom-profile/skills\n"
        "              customSkillDirs:\n"
        "                - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')\n",
    )
    return text.encode("utf-8")


def built_plugin(owner: Path, required_fields: tuple[str, ...]) -> bytes:
    artifact = owner / "lib/index.js"
    if not artifact.is_file():
        raise FileNotFoundError(f"Build the fork before packaging: {artifact}")
    modified = [path for path in (owner / "src").rglob("*.ts") if path.stat().st_mtime_ns > artifact.stat().st_mtime_ns]
    if modified:
        raise ValueError(f"Rebuild stale plugin {artifact}: {modified[0]}")
    code = artifact.read_bytes()
    for field in required_fields:
        if field.encode() not in code:
            raise ValueError(f"Built plugin does not include {field}: {artifact}")
    return code


def shared_peers(plugins: dict[Path, bytes], runtime: str) -> dict[str, str]:
    # Keep every shared module on the host's runtime resolution, rather than
    # embedding a second Cordis or any other DSH service implementation.
    peers = {}
    for owner, code in plugins.items():
        for name in re.findall(rb'^import[^\n]* from "([^"\n]+)";', code, re.MULTILINE):
            dep = name.decode()
            if dep.startswith("node:"):
                continue
            if dep.startswith(".") or dep.startswith("/"):
                raise ValueError(f"Unexpected unbundled import in {owner.name}: {dep}")
            version = manifest(owner / "node_modules" / dep / "package.json")["version"]
            if dep in peers and peers[dep] != version:
                raise ValueError(f"Shared dependency version conflict: {dep}")
            peers[dep] = version
    peers["@deepseek-ai/dsh-agent-preset-registry"] = runtime
    for dep, path in {
        "@deepseek-ai/cordis": ROOT / "vendor/cordis/package.json",
        "@deepseek-ai/cordis-plugin-include": ROOT / "vendor/include/package.json",
        "@deepseek-ai/cordis-plugin-loader": ROOT / "vendor/loader/package.json",
        "js-yaml": ROOT / "node_modules/js-yaml/package.json",
    }.items():
        peers[dep] = manifest(path)["version"]
    return dict(sorted(peers.items()))


def package_manifest(version: str, runtime: str, peers: dict[str, str]) -> dict:
    """Use the reviewed DSH range for lockstep packages, not for third-party peers."""
    compat = manifest(ROOT / "downstream/dsh-compat.json")
    if runtime not in compat["tested"]:
        raise ValueError(f"Review DSH {runtime} before packaging; see downstream/COMPATIBILITY.md")
    dsh_range = compat["range"]

    return {
        "name": NAME,
        "version": version,
        "description": "Personal workspace instruction and skill loaders with a separate Standard-derived preset.",
        "type": "module",
        "license": "MIT",
        "engines": {"dsh": dsh_range},
        "exports": {
            ".": "./lib/preset.js",
            "./agent-instructions": "./lib/agent-instructions.js",
            "./skill-filesystem": "./lib/skill-filesystem.js",
            "./project-sources": "./lib/project-sources.js",
            "./package.json": "./package.json",
        },
        "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
        # Cordis, Schemastery and external libraries have independent patch releases.
        "peerDependencies": {
            name: dsh_range if name.startswith("@deepseek-ai/dsh-") else f"~{value}"
            for name, value in peers.items()
        },
        # Desktop supplies these modules from its installation, outside the
        # profile's pnpm dependency graph. Optional metadata avoids duplicate
        # downloads; the loaders still require the host modules at runtime.
        "peerDependenciesMeta": {name: {"optional": True} for name in peers},
    }


def make_bundle(version: str, output_dir: Path, host_node_modules: Path | None = None) -> Path:
    runtime = manifest(ROOT / "package.json")["version"]
    for owner in (INSTRUCTIONS, SKILLS, WEB):
        if manifest(owner / "package.json")["version"] != runtime:
            raise ValueError(f"Version mismatch: {owner}")
    instruction_code = built_plugin(INSTRUCTIONS, ("projectInstructionFiles",))
    skill_code = built_plugin(SKILLS, ("projectSkillDirs", "includeProjectDefaults", "includeUserDefaults"))
    peers = shared_peers({INSTRUCTIONS: instruction_code, SKILLS: skill_code}, runtime)
    if host_node_modules is not None:
        runtime = manifest(host_node_modules / "@deepseek-ai/dsh/package.json")["version"]
        peers = {name: manifest(host_node_modules / name / "package.json")["version"] for name in peers}
    package = package_manifest(version, runtime, peers)
    files = {
        "package.json": (json.dumps(package, ensure_ascii=False, indent=2) + "\n").encode(),
        "cordis.patch.yml": (f"- insert:\n    - id: preset-{PRESET_ID}\n      name: {NAME}\n      config:\n        pluginOverrides: {{}}\n").encode(),
        "preset.template.yml": preset_patch(),
        "lib/preset.js": (Path(__file__).with_name("preset.js")).read_bytes(),
        "lib/project-sources.js": (Path(__file__).with_name("project-sources.js")).read_bytes(),
        "lib/agent-instructions.js": instruction_code,
        "lib/skill-filesystem.js": skill_code,
        "LICENSE": (ROOT / "LICENSE").read_bytes(),
    }
    output_dir.mkdir(parents=True, exist_ok=True)
    output = output_dir / f"{NAME}-{version}.tgz"
    if output.exists():
        raise FileExistsError(f"Use a new version or output directory: {output}")
    with output.open("xb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as archive:
            for name, data in sorted(files.items()):
                entry = tarfile.TarInfo(f"package/{name}")
                entry.size = len(data)
                entry.mode = 0o644
                archive.addfile(entry, io.BytesIO(data))
    with tarfile.open(output, "r:gz") as archive:
        if set(archive.getnames()) != {f"package/{name}" for name in files}:
            raise ValueError("Bundle archive inventory does not match")
        for name, data in files.items():
            if archive.extractfile(f"package/{name}").read() != data:
                raise ValueError(f"Bundle archive mismatch: {name}")
    return output


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", required=True, help="Unique semver for this bundle release")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "dist" / NAME)
    parser.add_argument(
        "--host-node-modules", type=Path,
        help="Directory containing the target Desktop's extracted node_modules manifests; "
        "smoke-test the resulting bundle against that runtime before distributing it",
    )
    args = parser.parse_args()
    if not re.fullmatch(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?", args.version):
        parser.error("--version must be a semantic version without path separators")
    print(make_bundle(args.version, args.output_dir.resolve(), args.host_node_modules))


if __name__ == "__main__":
    main()
