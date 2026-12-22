"""Run the exact self-tests shipped in the Scientific Discovery pack."""
from pathlib import Path
import runpy, sys
root=Path(__file__).resolve().parents[1]/'catalog-content/scientific-discovery/skills/science-protocol/scripts'
sys.path.insert(0,str(root))
runpy.run_path(str(root/'test_checks.py'),run_name='__main__')
