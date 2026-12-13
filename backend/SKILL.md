---
name: chiron-cli
description: Configure, manage, and use Chiron through its CLI, including capabilities, knowledge bases, partners, memory, sessions, notebooks, providers, skills, and the server or Web app.
---

# Chiron CLI Skill

> Teach your AI agent to configure, manage, and use Chiron — an intelligent learning platform — entirely through the command line.

## When to Use

Use this skill when the user wants to:
- Set up or configure Chiron
- Diagnose problems in an existing Chiron installation
- Chat with Chiron or run a capability (deep solve, quiz generation, deep research, visualize, math animation, mastery path)
- Create, manage, or search knowledge bases
- Create, manage, or run Partners (IM-connected companions)
- Search, install, or manage skills from a hub (EduHub or ClawHub)
- Inspect or maintain interactive Books
- View or manage learning memory, sessions, or notebooks
- Start the Chiron API server or the full Web app

## Prerequisites

- Python 3.11–3.14
- For the 1.7.0 modular release, `pip install "chiron[full]"` installs the packaged Web app; bare `chiron` (or the `chiron-cli` compatibility alias) installs core CLI/SDK only. For development, use source or local wheels. Source installs require `pip install -r requirements/full.txt` followed by `pip install -e . --no-deps`; add Node.js 22 LTS and `npm ci --legacy-peer-deps` in `web/` for the Web UI. See the setup guide for upgrading from 1.6.15 without changing the runtime home.
- Run `chiron init` for first-time interactive setup. It walks a guided wizard (ports → LLM → embedding → search → review) and writes the same settings as the Web Settings page under `data/user/settings`. Add `--cli` to skip the ports step for CLI-only use, or `--home <path>` to target a specific workspace.

## Agent Setup

Start with the [developer and agent handbook](docs-for-dev/README.md) to find
the relevant setup, architecture, development, testing, or feature guide.
When the user asks you to install, configure, or troubleshoot Chiron, follow
[docs-for-dev/AGENT_SETUP.md](docs-for-dev/AGENT_SETUP.md). It covers cloning,
environment preparation, credential sources, optional RAG/search, startup,
and verification, plus a [troubleshooting approach](docs-for-dev/AGENT_SETUP.md#6-troubleshooting)
for existing installations. Read it before changing settings; reuse existing checkouts
and preserve the user's files. Keep `CHIRON_HOME` consistent for all commands.

```bash
chiron init --non-interactive          # Create missing defaults; no model selected
chiron config providers               # Discover supported providers as JSON
chiron config apply setup.json --check # Validate without settings writes/network
chiron config apply setup.json         # Apply complete setup profiles from JSON
chiron config show                    # Inspect configuration with credentials redacted
chiron doctor --format json           # Check local readiness
chiron doctor --online --format json  # Small live LLM request (provider usage)
```

Use the guide's setup JSON schema, with `api_key_env` referencing a credential
in the CLI process's environment. Never print keys or place literal keys in
the setup JSON. For missing credentials/model choices, ask the user for the
source/selection; continue independent preparation. Use the installed CLI's
`--help` to confirm commands when working with an older release. Saving settings
is not proof of readiness: report actual verification and any unfinished step.

## Commands

Examples below cover the full installation and optional add-ons. Core provides
`chat` and `ask_questions`; other capabilities and resource commands require
their owning modules. Check `chiron module list` for installed/enabled/ready
states and `chiron plugin list` for registered capabilities and tools. Stop
Chiron before changing modules. Source checkouts use `module enable/disable`
and `python scripts/install_extras.py <extra>` for optional dependencies;
wheel installations also support `module install/uninstall`. For local builds,
pass `--wheelhouse /path/to/wheels` to `module install` (see [Modules](docs-for-dev/MODULES.md)).

### Chat & Capabilities

```bash
# Interactive REPL
chiron chat
chiron chat --capability deep_solve --kb my-kb --tool web_search

# One-shot capability execution
chiron run chat "Explain Fourier transform"
chiron run deep_solve "Solve x^2 = 4" --kb textbook
chiron run deep_question "Linear algebra" --config num_questions=5
chiron run deep_research "Attention mechanisms" --kb papers --config mode=report --config depth=standard
chiron run visualize "Plot the unit circle"
chiron run math_animator "Visualize a Fourier series"

# Capabilities accepted by `run` / `chat -c`:
# Discover current capabilities and tool availability with `chiron plugin list`.

# Options for `run`:
#   --session <id>         Resume existing session
#   --tool/-t <name>       Enable tool (repeatable)
#   --kb <name>            Knowledge base (repeatable)
#   --notebook-ref <ref>   Notebook reference, "<notebook_id>:<rec1>,<rec2>" (repeatable)
#   --history-ref <id>     Referenced session id (repeatable)
#   --language/-l <code>   Response language (default: en)
#   --config <key=value>   Capability config (repeatable)
#   --config-json <json>   Capability config as JSON
#   --format/-f <fmt>      Output format: rich | json (default: rich)
```

`chiron chat` accepts the same `--session / --tool / --kb / --notebook-ref / --history-ref / --language / --config / --config-json` options, plus `--capability/-c <name>` to set the initial capability.

**Tools** for `--tool` / `-t`: user-toggleable tools are `brainstorm`, `web_search`, `paper_search`, `zotero_search`, `reason`, `geogebra_analysis`, `imagegen`, and `videogen`. Context-gated tools (`rag`, `exec`, memory, notebook, …) mount according to context/capability rules; `--tool` does not bypass those rules. Mount a knowledge base with `--kb` for RAG; Knowledge Frontier also needs the research module. Run `chiron plugin list` for the registered set.

### Knowledge Bases

```bash
chiron kb list [--format rich|json]              # List all knowledge bases
chiron kb info <name>                            # Show knowledge base details (JSON)
chiron kb create <name> --doc file.pdf           # Create from documents (--doc/-d repeatable)
chiron kb create <name> --docs-dir ./papers      # ...or from a directory of documents
chiron kb add <name> --doc more.pdf              # Add documents incrementally
chiron kb search <name> "query text" [--mode hybrid] [--format rich|json]
chiron kb eval <name> --dataset qa.jsonl [--top-k 5] [--mode hybrid] [--save report.json]
#   Scores retrieval quality against a QA set (JSONL: {"query": ..., "gold": [...]});
#   reports Recall@k / Precision@k / nDCG@k / MRR / MAP / Hit@k per case and averaged.
chiron kb set-default <name>                     # Set as default KB
chiron kb delete <name> [--force]                # Delete a knowledge base
```

### Partners

Partners are IM-connected learning companions (the former "TutorBot").

```bash
chiron partner list                              # List all partners
chiron partner create <id> -n "My Tutor"         # Create and start a new partner
#   -n/--name <text>   Display name
#   -s/--soul <md>     Soul markdown (the persona)
#   -m/--model <id>    Model override
chiron partner start <id>                        # Start a partner
chiron partner stop <id>                         # Stop a running partner
```

### Skills

Install and manage skills, including packages from EduHub and ClawHub.
Hub refs use `<hub>:<slug>[@version]` (the hub prefix defaults to `eduhub`).

```bash
chiron skill search "flashcards" [--hub clawhub] [--limit 10]
chiron skill install clawhub:some-skill[@1.2.0] [--name local-name] [--force] [--allow-unverified]
chiron skill list                                # List local skills (with hub provenance)
chiron skill remove <name>                       # Remove a user-layer skill
```

### Books

Maintenance commands for the BookEngine (authoring/reading is via the Web app).

```bash
chiron book list                                 # List all books (flags stale pages)
chiron book health <book_id>                     # Inspect KB drift + log.md health
chiron book refresh-fingerprints <book_id>       # Re-snapshot KB fingerprints
```

### Memory

```bash
chiron memory show [<target>]    # target: L3 (all global docs, default) | L2 (all surfaces) | a doc name (e.g. profile, chat)
chiron memory clear [<target>]   # target: all (default) | trace (all L1) | a surface name (clears that surface's L1)
#   --force/-f   Skip confirmation
```

### Sessions

```bash
chiron session list [--limit 20]                 # List sessions
chiron session show <id> [--format rich|json]    # View session messages
chiron session open <id>                         # Resume session in the REPL
chiron session rename <id> --title "..."         # Rename a session
chiron session delete <id>                       # Delete a session
```

### Notebooks

```bash
chiron notebook list                             # List notebooks
chiron notebook create <name> [--description "..."]
chiron notebook show <notebook_id> [--format rich|json]
chiron notebook add-md <notebook_id> <file.md> [--title "..."] [--type chat|question|research|solve]
chiron notebook replace-md <notebook_id> <record_id> <file.md>
chiron notebook remove-record <notebook_id> <record_id>
```

### Providers

```bash
chiron provider login openai-codex               # OAuth login for OpenAI Codex
chiron provider login github-copilot             # Sign in through GitHub device flow
chiron provider login codebuddy                  # Validate CodeBuddy SDK login / open login
```

### System

```bash
chiron config show [--home <path>]               # Print resolved configuration (redacted)
chiron config providers                          # Supported setup providers as JSON
chiron config apply <file.json> [--check] [--home <path>] # Apply/validate setup JSON
chiron plugin list                               # List registered tools and capabilities
chiron plugin info <name>                         # Show a tool/capability's schema + availability
chiron module list                               # Inspect installed / enabled / ready states
chiron serve [--host 0.0.0.0] [--port 8001] [--reload]   # Start the API server
chiron start [--home <path>] [--detach] [--no-browser] # Launch backend + frontend
chiron stop [--home <path>]                      # Stop a detached launcher
chiron init [--cli] [--home <path>] [--non-interactive] # Wizard or missing defaults
chiron doctor [--online] [--format json]         # Local readiness / optional live LLM probe
```

## REPL Slash Commands

Inside `chiron chat`, use these:

| Command | Effect |
|:---|:---|
| `/quit` | Exit REPL |
| `/session` | Show current session id |
| `/status` | Print the current REPL state |
| `/new` or `/clear` | Start a new session context |
| `/regenerate` or `/retry` | Re-run the last user message |
| `/tool on\|off <name>` | Toggle a tool |
| `/cap <name>` | Switch capability |
| `/kb <name>\|none` | Set or clear knowledge base |
| `/history add <id>` / `/history clear` | Manage history references |
| `/notebook add <ref>` / `/notebook clear` | Manage notebook references |
| `/show last\|<n>` | Expand a captured tool result or thinking block |
| `/refs` | Show all active references |
| `/config show\|set\|clear` | Manage capability config |

## Typical Workflows

**First-time source setup (after preparing the environment in the setup guide):**
```bash
cd Chiron
python -m pip install -r requirements/full.txt
python -m pip install -e . --no-deps
python -m pip check
chiron module list
chiron init        # Interactive guided setup (add --cli for CLI-only)
```

For the Web UI, install Node.js 22 LTS and run `npm ci --legacy-peer-deps`
in `web/` before starting. CLI-only users can skip frontend setup. Follow the
setup guide's readiness checks; initialization alone does not verify the model.

**Daily learning:**
```bash
chiron chat --kb textbook --tool web_search
```

**Build a knowledge base from documents:**
```bash
chiron kb create physics --doc ch1.pdf --doc ch2.pdf
chiron run chat "Explain Newton's third law" --kb physics
```

**Generate quiz questions:**
```bash
chiron run deep_question "Thermodynamics" --kb physics --config num_questions=5
```

**Run the full Web app locally:**
```bash
chiron start       # backend + frontend; Ctrl+C to stop
```
