# chiron-cli

CLI-only Chiron distribution. It installs the `chiron` command and the
Python modules required for terminal workflows, RAG, document parsing, and model
provider integrations, but it does not ship the packaged Next.js Web assets or
FastAPI/Uvicorn server dependencies used by `chiron start`.

Install from the repository root when you want a local CLI-only environment:

```bash
python3 -m venv .venv-cli
source .venv-cli/bin/activate
python -m pip install --upgrade pip
python -m pip install -e ./packaging/chiron-cli
```

Keep the checkout in place after installation because editable installs point
the `chiron` command at these source files.
