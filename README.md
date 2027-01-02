# QLineage

[![Validate](https://github.com/vebrisatriadi/qlineage/actions/workflows/ci.yml/badge.svg)](https://github.com/vebrisatriadi/qlineage/actions/workflows/ci.yml)
[![Node.js 24 LTS](https://img.shields.io/badge/Node.js-24%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/en/about/previous-releases)

**A private, browser-based SQL lineage workspace.** Paste a query, inspect its dependency graph, and understand the blast radius of a change without connecting QLineage to a data warehouse.

[Open QLineage at qlineage.app](https://qlineage.app/)

![QLineage workspace](public/og.png)

## What it does

QLineage turns a SQL statement into an interactive graph of sources, dbt references, CTEs, subqueries, joins, and final output columns. It is designed for reviewing a model, debugging an unexpected metric, or explaining a transformation to another engineer.

| Capability | How it helps |
| --- | --- |
| **Interactive lineage graph** | Maps sources, dbt models, CTEs, recursive CTEs, subqueries, joins, and the final output. |
| **SQL to graph navigation** | Select a node to inspect it and jump directly to its SQL definition. |
| **Impact tracing** | Highlights the upstream inputs and downstream consumers for the selected node. |
| **Column context** | Shows projected fields and detected join fields. |
| **Column lineage** | Select a projected column to see the source columns and intermediate projections that feed its expression. |
| **Downstream column impact** | Select a source column to find the intermediate and final output columns that use it. |
| **[Schema Catalog](https://qlineage.app/guide/schema-catalog)** | Share source definitions between queries and preview column changes across their latest drafts. |
| **[SQL version history](https://qlineage.app/guide/sql-version-history)** | Save a draft with Ctrl/Cmd+S or visualize a changed query. Open History to pin versions, compare two revisions, or restore an earlier query as a new version. |
| **Version comparison** | Compares filters, joins, grouping, set operations, ordering, limits, and output expressions side by side. |
| **SQL impact analysis** | Separates changes to individual calculations from possible changes to the rows behind a result. |
| **SQL guardrails** | Blocks common structural errors, including duplicate CTE names, and flags `SELECT *` as a review warning. |
| **Saved queries** | Keeps named queries, their graph layouts, and optional schemas in the browser, with portable JSON backups. |
| **Shareable output** | Exports the graph as SVG, PNG, or JPG for design docs and pull requests. |

## Privacy and data handling

QLineage analyzes SQL in the browser. It does not execute a query, connect to Snowflake, BigQuery, Redshift, Databricks, PostgreSQL, or another warehouse, and does not send pasted SQL to an application server.

History keeps 50 unpinned automatic versions per query plus manual saves, pins and restores. **Backup with history** includes previous SQL, notes, dialects and schemas. Import that JSON as a separate query. Compare uses each side's saved context and the current parser. SQL diff works on invalid drafts. Graph diff shows changed relations and connections alongside impact analysis.

Named queries are stored in the browser's IndexedDB database. Theme preference is stored in `localStorage`. Use **Download workspace backup** in the **⋯** menu to download the current query, or **Import file** in the editor to restore a backup.

## Quick start

### Requirements

- [Node.js 24 LTS](https://nodejs.org/en/download) — this repository pins `24.22.1` in [`.nvmrc`](.nvmrc)
- npm (included with Node.js)

```bash
git clone https://github.com/vebrisatriadi/qlineage.git
cd qlineage
nvm use
npm ci
npm run dev
```

Open the local URL printed by Vinext and select **Open workspace**. Paste SQL into the editor at `/app` and select **Visualize**.

If you do not use `nvm`, install Node `24.22.1` or a compatible `24.x` release before running the commands. The supported range is `>=24.22.1 <25`.

## Daily workflow

1. **Add SQL** — paste a query, import a `.sql` file, or choose **Try an example** in an empty workspace. Choose a **SQL dialect** in the editor when you know which warehouse the query targets.
2. **Visualize** — QLineage validates the input and renders the dependency graph. After you edit the SQL, **Graph out of date** indicates that the graph still reflects the last successful visualization.
3. **Explore** — choose a search result or select a graph node to open the inspector. Select **Fit** to frame the graph, open **Details** to inspect joins, or enable **Trace dependencies** to highlight upstream and downstream relations.
4. **Review a change** — choose **Compare**, provide baseline and revised SQL, and review **Potential row impact** alongside expression changes. Expand an affected output to see the changed upstream expression or source and its dependency path.
5. **Switch or save a query** — choose the current query name in the editor to create, rename, or open a saved query. The editor shows autosave status. Export an image for documentation or download a JSON backup to move the current query between browser profiles.

## Reviewing SQL impact

In **Compare**, changing `WHERE status = 'paid'` to `WHERE status = 'shipped'` can affect `SUM(amount) AS revenue` even when the calculation is identical. **Potential row impact** lists the revised outputs that may receive different rows. Each relevant change includes a reason and, for upstream changes, a path to the final query. Unused CTEs still appear in the diff.

- Filters (`WHERE`, `HAVING`, `QUALIFY`), joins, `GROUP BY`, `DISTINCT`, set operators, `LIMIT`, `OFFSET`, and `FETCH` can affect row membership or multiplicity. A standalone `ORDER BY` is reported as a sort change. With a row limit in the same query it can also affect which rows are returned.
- **Output columns** shows direct expression changes. **Affected output columns** traces changed inputs or calculations through intermediate projections. Window definitions are compared for the expressions that reference them.
- This is a static review of the parsed SQL. It cannot predict actual values or prove equivalence. Incomplete dependencies, generated SQL, and unsupported syntax can hide changes. Verify sensitive metrics on representative data.

## Supported SQL patterns

QLineage recognizes common analytics-query constructs across PostgreSQL, Snowflake, BigQuery, Redshift, Databricks, ClickHouse, and dbt-style SQL:

- `WITH` and `WITH RECURSIVE` CTEs
- Nested subqueries and set operations
- Table and alias references, including comma-separated `FROM` lists
- `JOIN ... ON` and `JOIN ... USING` relationships
- Projections, aliases, aggregates, and casts
- dbt `ref()` and `source()` references

Select a column in **Final output columns** to trace its projection through CTEs and subqueries. Expand **Partial lineage** above the graph to see which SQL dependencies could not be mapped. Column lineage tracks inputs to the selected expression. Use **Trace dependencies** in the inspector to explore table dependencies such as joins and filters.

To see downstream impact, select a table or dbt model on the graph and choose a source column in the inspector. For a CTE or subquery, choose a column and switch to **Downstream**. The inspector lists affected projections and the graph highlights their paths. Unresolved SQL expressions may leave the results incomplete.

Choose **Schema → Schema Catalog** to create or link an ordered JSON catalog. Use the exact graph labels. A query override replaces an entire table. Queries created before catalogs keep their local schemas. **Preview changes** checks each linked draft in its own dialect with both schemas. Confirm renames explicitly. Inspect wildcard positions, dependencies, joins and filters, then click a finding to open its SQL. Incomplete results need manual review. **Apply changes** checks the preview for conflicts and saves a revision in IndexedDB. Load any earlier revision to preview and reapply it.

**Backup catalog** exports all revisions and linked drafts with their histories. Import the JSON into a separate catalog using **Import file**. Backups may contain sensitive SQL. Historical comparisons use the saved effective schema. Restore preserves differing tables as local overrides. Newly added shared tables remain visible.

Open **Schema** to paste or import JSON for the current query. Use the source labels shown on the graph and list columns in source order. For example, `{"sales.orders":["id","user_id","amount"],"users":["id","email"]}` lets QLineage expand simple `SELECT *` projections and resolve unqualified columns when only one known relation contains them. Wildcard modifiers, merged join columns, and inputs with insufficient schema can remain unresolved.

Use semicolons to separate SELECT statements, CREATE TABLE or VIEW AS SELECT, and INSERT SELECT. Later statements can read earlier targets, including temporary tables. Each statement has its own CTE scope. The last statement supplies the final columns. UPDATE FROM, MERGE INTO and DELETE USING provide partial mappings for simple writes. Review predicates, write branches and previous table state against the original SQL.

Column tracing maps UNION branches by position or BY NAME. INTERSECT and EXCEPT expose membership dependencies. Import schema for wildcard edits and two-way JOIN USING expansion. Click a field to inspect window keys and row dependencies, then select **All dependencies** to highlight them on the graph. Expand **Lineage analysis** to check column resolution. Recursive cycles, dynamic SQL, unsupported functions and missing schema can leave references unresolved.


**SQL dialect** offers Generic SQL, BigQuery, ClickHouse, Databricks, PostgreSQL, Redshift, and Snowflake. The choice controls editor highlighting and completions, plus lineage rules for supported date functions and quoted values. Examples include Redshift `DATEADD`, Databricks `TIMESTAMPDIFF`, and ClickHouse `toStartOfInterval(event_at, INTERVAL 15 MINUTE)`. It applies to the current graph and both queries in **Compare**, and is saved with the query and its JSON backup. Existing queries start in Generic SQL. Structural validation still runs locally and checks common SQL patterns.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run the local development server. |
| `npm run lint` | Check the source with ESLint. |
| `npm test` | Run the unit and regression tests. |
| `npm run test:e2e` | Run the Chromium workspace tests against a local server. Install Chromium first with `npx playwright install --only-shell chromium`. |
| `npm run bench:lineage` | Measure validation, parsing, and Compare on synthetic queries. Run on the same machine and Node version to compare results. |
| `npm run build` | Build the production Vinext bundle. |
| `npm run start` | Serve the production bundle after building. |

## Architecture

```mermaid
flowchart LR
  SQL[SQL editor or file] --> Validate[Client-side validation]
  Validate --> Parser[Lineage parser]
  Parser --> Graph[Interactive graph]
  Parser --> Inspector[Node inspector]
  Parser --> Compare[Version comparison]
  Graph --> Export[SVG / PNG / JPG]
  Workspace[IndexedDB workspace] <--> SQL
```

The parser and visualizer run on the client. Each saved query has a name, draft SQL, last visualized SQL, graph layout, and optional schema. The graph remains useful offline after the application bundle has loaded.

## Project structure

| Path | Responsibility |
| --- | --- |
| [`app/page.tsx`](app/page.tsx) | Public landing page and product metadata. |
| [`app/app/page.tsx`](app/app/page.tsx) | SQL workspace entry page. |
| [`app/Workspace.tsx`](app/Workspace.tsx) | Workspace state, graph canvas, inspector, and export flow. |
| [`app/guide/`](app/guide/) | Public SQL lineage guides, worked examples, and troubleshooting. |
| [`app/lib/query-scopes.ts`](app/lib/query-scopes.ts) | Script boundaries, target statements and set operation column alignment. |
| [`app/lib/sql-parser.ts`](app/lib/sql-parser.ts) | Client-side SQL validation and lineage parsing. |
| [`app/components/SqlEditor.tsx`](app/components/SqlEditor.tsx) | CodeMirror editor, syntax highlighting, folding, import, validation, and SQL jump-to behavior. |
| [`app/components/SqlComparison.tsx`](app/components/SqlComparison.tsx) | Client-side baseline-versus-revision comparison modal. |
| [`app/lib/lineage-types.ts`](app/lib/lineage-types.ts) | Shared node, edge, and column contracts. |
| [`app/lib/graph.ts`](app/lib/graph.ts) | Pure graph traversal for dependency tracing. |
| [`app/lib/lineage-comparison.ts`](app/lib/lineage-comparison.ts) | Pure diff logic for nodes, relationships, and output columns. |
| [`app/lib/row-impact.ts`](app/lib/row-impact.ts) | Row impact reasons and dependency paths for SQL comparisons. |
| [`app/lib/sql-lint.ts`](app/lib/sql-lint.ts) | Non-blocking SQL quality warnings. |
| [`app/lib/workspace-storage.ts`](app/lib/workspace-storage.ts) | IndexedDB persistence and JSON backup validation. |
| [`app/app/workspace.css`](app/app/workspace.css) | Workspace layout, theming, graph, and responsive styles. |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | Node 24 validation and Cloudflare production deployment. |

## Development guidelines

- Keep parsing deterministic and client-side. Cover new parser behavior with regression tests.
- Keep shared data contracts in `app/lib/lineage-types.ts`; avoid redefining node or edge shapes in components.
- Keep editor-specific browser behavior in `SqlEditor` and graph calculations in `app/lib`.
- Run `npm run lint`, `npm test`, `npm run test:e2e`, and `npm run build` before opening a pull request.
- Preserve the privacy model: a new feature must not upload submitted SQL by default.

## CI/CD

Every pull request and push to `main` or a `codex/*` branch installs dependencies and runs lint, unit tests, Chromium workspace tests, the lineage benchmark, and the production build on the Node version pinned in `.nvmrc`. The benchmark logs median runtimes without a timing threshold because shared runner performance can vary.

When a pull request is merged into `main`, the workflow deploys the validated build to the existing `qlineage` Cloudflare Worker at `https://qlineage.app`. The deploy job serializes production releases and checks that the build is still the tip of `main` before promoting the new Worker version. Cloudflare continues to manage the existing domain and routes.

To enable deployment, create the `production` environment under **GitHub repository Settings → Environments** and add these environment secrets.

| Secret | Value |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Account ID for the Cloudflare account that owns the `qlineage` Worker. |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token with **Workers Scripts: Edit** permission scoped to that account. |

The Cloudflare **Edit Cloudflare Workers** template can be used to create the token. [Cloudflare Workers authentication guide](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/#1-authentication)

## License

This repository does not currently declare a license. Add one before redistributing the project or accepting external contributions under defined terms.
