"""Hygiene tests: public-SDK-only imports and generated manifest consistency."""

from __future__ import annotations

import ast
import sys
import unittest
from pathlib import Path

from support import PLUGIN, ROOT

FORBIDDEN_TOP = {"hermes_cli", "agent", "tools", "run_agent", "hermes_agent", "persistence"}
FORBIDDEN_SDK = {"hermes_sdk.snapshots"}
PLUGIN_SOURCES = [ROOT / "__init__.py", *sorted((ROOT / "hermes_swarm").glob("*.py"))]


def imported_modules(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                found.add(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            found.add(node.module)
    return found


class PublicSurfaceTests(unittest.TestCase):
    def test_no_private_core_imports_in_plugin_code(self):
        offending = []
        for path in PLUGIN_SOURCES:
            for module in imported_modules(path):
                top = module.split(".")[0]
                if top in FORBIDDEN_TOP or module in FORBIDDEN_SDK:
                    offending.append(f"{path.relative_to(ROOT)}: {module}")
        self.assertEqual(offending, [], "private Hermes imports are not allowed (C9)")

    def test_only_hermes_sdk_or_stdlib_or_pydantic_imports(self):
        allowed_third_party = {"pydantic", "ruamel", "fastapi"}
        bad = []
        for path in PLUGIN_SOURCES:
            for module in imported_modules(path):
                top = module.split(".")[0]
                if top.startswith("hermes_sdk"):
                    continue
                if top in sys.stdlib_module_names or top in allowed_third_party:
                    continue
                if top in ("hermes_swarm",):
                    continue
                bad.append(f"{path.relative_to(ROOT)}: {module}")
        self.assertEqual(bad, [])

    def test_no_monkeypatch_or_dynamic_core_rebind(self):
        for path in PLUGIN_SOURCES:
            text = path.read_text(encoding="utf-8")
            for needle in ("sys.modules[", "importlib.import_module", "setattr(", "monkeypatch"):
                self.assertNotIn(needle, text, f"{path.name} must not use {needle}")


class ManifestConsistencyTests(unittest.TestCase):
    def test_manifest_matches_declarations(self):
        from ruamel.yaml import YAML

        manifest = YAML(typ="safe").load((ROOT / "plugin.yaml").read_text(encoding="utf-8"))
        declared = PLUGIN.declarations()
        for key, names in declared.items():
            self.assertEqual(manifest.get(key, []), names, key)

    def test_requires_hermes_floor_and_entry_naming(self):
        from ruamel.yaml import YAML

        manifest = YAML(typ="safe").load((ROOT / "plugin.yaml").read_text(encoding="utf-8"))
        self.assertEqual(manifest["name"], "hermes-swarm")
        self.assertEqual(manifest["requires_hermes"], ">=1.1.1")
        self.assertEqual(manifest["license"], "MIT")
        self.assertTrue((ROOT / "__init__.py").is_file())
        self.assertFalse((ROOT / "__init__.py").is_symlink())


if __name__ == "__main__":
    unittest.main()
