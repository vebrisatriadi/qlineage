# QLineage

QLineage turns a SQL query into an interactive lineage graph in the browser. It does not connect to a warehouse or send the submitted SQL to a server.

## Project layout

| Path | Responsibility |
| --- | --- |
| `app/page.tsx` | Workspace state, SQL parsing orchestration, canvas and inspector composition. |
| `app/components/SqlEditor.tsx` | CodeMirror configuration, SQL input, folding, validation presentation, and import control. |
| `app/components/SqlComparison.tsx` | Client-side workspace for comparing a baseline SQL query to a revised version. |
| `app/lib/lineage-types.ts` | Shared lineage model types, node labels, and display helpers. |
| `app/lib/graph.ts` | Graph traversal utilities such as upstream and downstream impact tracing. |
| `app/lib/lineage-comparison.ts` | Pure lineage diff calculation for nodes, relationships, and output columns. |
| `app/lib/sql-lint.ts` | Pure SQL quality checks, including non-blocking `SELECT *` warnings. |
| `app/lib/sql-validation.ts` | Token-based client-side validation for query structure, CTEs, clauses, joins, and statement safety. |
| `app/globals.css` | Workspace layout, graph, inspector, responsive, and theme styles. |

## Local development

```bash
npm run dev
```

Build the production bundle with:

```bash
npm run build
```

## Design boundaries

- Keep SQL parsing deterministic and browser only. New parser behavior belongs beside the existing parser helpers in `app/page.tsx` until it is extracted as one tested unit.
- Keep shared contracts in `app/lib/lineage-types.ts`; components should not redefine node or edge shapes.
- Keep browser specific editor behavior inside `SqlEditor` so the workspace page stays focused on application state.
- Put graph traversals and pure graph calculations in `app/lib/graph.ts` so they can be tested independently when tests are added.
