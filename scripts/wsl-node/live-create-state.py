#!/usr/bin/python3
import json
from pathlib import Path

path = Path("/var/lib/orbit-node/.orbit/config.json")
config = json.loads(path.read_text())
config.setdefault("projects", {})["gate-b2b-metadata"] = {
    "display_name": "Gate B2b metadata fixture",
    "path": "/var/lib/orbit-node/gate-b2b-project",
    "source": "gate-b2b-lifecycle",
}
path.write_text(json.dumps(config, indent=2) + "\n")
