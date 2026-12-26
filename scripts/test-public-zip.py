import json
from pathlib import Path
from shutil import make_archive
from tempfile import TemporaryDirectory
from zipfile import ZipFile

dist = Path(__file__).resolve().parents[1] / "dist"
with TemporaryDirectory() as temp:
    archive = make_archive(f"{temp}/extension", "zip", dist)
    with ZipFile(archive) as package:
        manifest = json.loads(package.read("manifest.json"))
        assert manifest["externally_connectable"]["matches"] == [
            "https://shoken-webapp.pages.dev/*"
        ]
        assert "tabs" not in manifest.get("permissions", [])
        assert manifest["background"]["service_worker"] in package.namelist()
        for name in package.namelist():
            if name.endswith(".js") or name == "manifest.json":
                assert b"localhost" not in package.read(name).lower(), name
