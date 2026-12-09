"""Run a product's docs source generators, as declared in its docs-generators.json.

Usage: python run_source_generators.py <config>

Run it in the product's own Python environment (e.g. `uv run`): each script runs
with this interpreter. Paths in the config are relative to the config file:

    {
      "cwd": "documentation",
      "scripts": [["generate_examples_list.py", "--inquanto_path", "../inquanto"]],
      "outputs": ["docs/tutorials/_examples_list.mdx"]
    }

Each script's output directories are created first, and the run fails if a
declared output wasn't written.
"""

import json
import subprocess
import sys
from pathlib import Path

config_file = Path(sys.argv[1]).resolve()
root = config_file.parent
config = json.loads(config_file.read_text(encoding="utf-8"))
cwd = root / config.get("cwd", ".")
outputs = [root / out for out in config.get("outputs", [])]

for out in outputs:
    out.parent.mkdir(parents=True, exist_ok=True)

for script, *args in config["scripts"]:
    print(f"[source-generators] {script} {' '.join(args)}", flush=True)
    subprocess.run([sys.executable, script, *args], cwd=cwd, check=True)

missing = [str(out.relative_to(root)) for out in outputs if not out.exists()]
if missing:
    sys.exit(f"[source-generators] declared outputs not written: {', '.join(missing)}")
