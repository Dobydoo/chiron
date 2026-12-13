# Chiron backend

The Python backend of Chiron, the AI Learning & Workspace that runs on
your server or your desktop. It serves the API, the agent engine, the
library, tasks and practice, calendar, notes, and email, and it talks
to the AI provider you configure with your own key (BYOK).

## Layout

- `chiron/` the backend package: API routers, agent loop, services.
- `chiron_cli/` the `chiron` command line interface.
- `chiron_web/` the bundled web frontend package.
- `data/` runtime data for this install. It is yours; back it up.

## Run

From the repository root, the release start script is the supported
entry point:

```bash
tools/start.sh
```

For development, with the project virtualenv active:

```bash
cd backend
python -m chiron serve --host 127.0.0.1 --port 8001
```

Runtime home defaults to the `backend/` folder and can be set with
`CHIRON_HOME`. Older `DEEPTUTOR_*` environment variables are still
honoured when the `CHIRON_*` name is not set.

## License

Apache 2.0. See `LICENSE`, `NOTICE`, and `THIRD_PARTY_NOTICES.md`.
