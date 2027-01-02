# Pagefind Indexer: CLI Arguments

While most configuration lives in the YAML/JSON file, the script accepts the following Command Line arguments which override or supplement the config:

| Argument | Description | Default |
| :--- | :--- | :--- |
| `-c, --config` | **Required.** Path to the configuration file: JSON, YAML, or (TypeScript implementation only) a JS/TS module (`.js`/`.mjs`/`.cjs`/`.ts`/`.mts`/`.cts`) — see the [Configuration Guide](./config.md#javascripttypescript-configuration-typescript-implementation-only) and [Writing Enrichment Plugins](./plugins.md). | None |
| `-h, --help` | Shows the help message and exits. | None |
| `-s, --source` | Source directory (Overrides `files.source`). Ignored for sources-only indexes (no `files:` section). | Config value |
| `-o, --output` | Output directory (Overrides `files.output`). Required for sources-only indexes (no `files.output` to fall back on). | `<source>/pagefind` |
| `--index NAME` | Build only the named index (repeatable). With multiple indexes in one config file, omitting this builds **all** of them sequentially. `-s`/`-o` apply to the first selected index only (with a warning when more than one is selected). Unknown names exit `2` listing the available names. | All indexes |
| `-l, --limit` | **Max Wikidata API requests per second.** Prevents IP bans. | `1` |
| `-d, --debug` | Enables verbose DEBUG logging. | `False` |

Pagefind service options (`max_fragments`, `keep_index_url`, …) are set via the config file's `pagefind:` section, not CLI flags — see the [Configuration Guide](./config.md#the-pagefind-section-optional).

Precedence for `source`/`output` is: **CLI flag > config (`files.source`/`files.output`) > default** (`<source>/pagefind` for output). Relative paths are resolved against the current working directory, exactly as before. When a multi-index file selects more than one index, `-s`/`-o` affect only the first selected index; give each index its own `files.output` in the config for per-index output directories. If any index fails, the remaining indexes still run and the process exits non-zero (`1`).
