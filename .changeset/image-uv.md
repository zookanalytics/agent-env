---
"@zookanalytics/agent-env": minor
---

Add `uv` to the managed image and allow PyPI (`pypi.org`, `files.pythonhosted.org`) through the firewall, so Python scripts with dependencies can run in any instance without per-repo setup. uv runs on the image's system Python; scripts that pin a different Python version still need the repo to allow the interpreter download.
