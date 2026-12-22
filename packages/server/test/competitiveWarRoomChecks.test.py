"""Run the same offline checks shipped in the installable skill."""
from pathlib import Path
import runpy
runpy.run_path(str(Path(__file__).resolve().parents[1]/"catalog-content/competitive-war-room/skills/ci-protocol/scripts/test_checks.py"),run_name="__main__")
