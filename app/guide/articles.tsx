import Link from 'next/link';
import type { ReactNode } from 'react';
import { exampleSql } from '../lib/example-sql';
import { SqlExample } from './SqlExample';
import {
  ambiguityExample,
  baselineExample,
  columnExample,
  cteExample,
  dbtExample,
  joinExample,
  recursiveExample,
  revisionExample,
  subqueryExample,
} from './examples';
import type { GuideTopic } from './topics';

type GuideArticle = {
  intro: string;
  sections: { id: string; title: string; content: ReactNode }[];
  related: GuideTopic[];
};

export const articles: Record<GuideTopic, GuideArticle> = {
  'sql-lineage': {
    intro: 'SQL lineage maps the tables, models, and intermediate results that contribute to a query’s output. Use it to see where a metric comes from, what changes when you edit a query, and which joins or filters to review.',
    sections: [
      {
        id: 'read-the-graph',
        title: 'How to read a SQL lineage graph',
        content: <>
          <p>Read each edge from an input to the result that uses it. A <strong>source</strong> is a relation named in the SQL. A <strong>CTE</strong> or <strong>subquery</strong> is an intermediate query, and <strong>FINAL OUTPUT</strong> represents the outer SELECT.</p>
          <p><strong>Upstream</strong> dependencies feed the selected node. <strong>Downstream</strong> dependencies consume it. For an incorrect output metric, start at FINAL OUTPUT and work upstream. Before editing a CTE, follow its downstream consumers to see which parts of the query use it.</p>
          <p>Table-level lineage tells you which relations contribute to a result. <Link href="/guide/column-lineage">Column-level lineage</Link> follows the inputs to a particular expression, such as the amount and discount used to calculate net revenue.</p>
        </>,
      },
      {
        id: 'visualize',
        title: 'Build a graph from a SQL query',
        content: <>
          <ol>
            <li>Open the <Link href="/app" prefetch={false}>QLineage workspace</Link> and paste the example below, or select <strong>Try an example</strong> in an empty workspace.</li>
            <li>Choose <strong>Visualize</strong>, then <strong>Fit</strong> to frame the graph. Each sales table feeds its own CTE, and both CTEs feed FINAL OUTPUT.</li>
            <li>Select <code>paid_orders</code> and choose <strong>Trace dependencies</strong> in the inspector to highlight its upstream input and downstream consumer. Select <strong>SQL</strong> to jump to the definition.</li>
            <li>Select FINAL OUTPUT, then <code>net_revenue</code> under <strong>Final output columns</strong> to see the columns used in the calculation.</li>
          </ol>
          <SqlExample title="Paid orders and refunds by customer" sql={exampleSql} />
        </>,
      },
      {
        id: 'interpret',
        title: 'Use the graph to investigate a change',
        content: <>
          <p>In the example, the <code>status = &apos;paid&apos;</code> filter decides which order rows reach <code>paid_orders</code>. The LEFT JOIN connects the result to refunds by customer. The output expression then subtracts the refund total, using zero when there is no match.</p>
          <p>For an unexpected total, inspect those three pieces in order. Check which rows qualified, how they matched, and how the output was calculated. For a before-and-after query, use <Link href="/guide/compare-sql">SQL version comparison</Link> to see those edits side by side. Confirm row counts and totals with a warehouse test when the change affects production reporting.</p>
        </>,
      },
    ],
    related: ['column-lineage', 'sql-joins', 'compare-sql'],
  },
  'column-lineage': {
    intro: 'Column-level lineage traces a selected output column back to the input columns used to calculate it, including aliases and intermediate projections.',
    sections: [
      {
        id: 'trace-a-column',
        title: 'Trace a calculated column through a CTE',
        content: <>
          <p>This query renames <code>net_amount</code> to <code>net_revenue</code> in the final SELECT. The CTE calculates <code>net_amount</code> using <code>sales.orders.amount</code> and <code>sales.orders.discount</code>.</p>
          <SqlExample title="Column lineage through an alias" sql={columnExample} />
          <ol>
            <li>Paste the query into QLineage and select <strong>Visualize</strong>.</li>
            <li>Select FINAL OUTPUT and choose <code>net_revenue</code> under <strong>Final output columns</strong>.</li>
            <li>Read <strong>Source columns</strong> in the inspector, then choose <strong>View on graph</strong> to highlight the path through <code>priced_orders</code>.</li>
          </ol>
        </>,
      },
      {
        id: 'expression-dependencies',
        title: 'Distinguish expression inputs from row filters',
        content: <>
          <p>In <code>SUM(o.amount)</code>, the projected value depends on <code>o.amount</code>. If the query also filters on <code>o.status</code>, that filter decides which rows enter the sum. QLineage’s column trace follows the output expression. Use the node’s SQL definition and join conditions to investigate which rows contribute.</p>
          <p>A computed column can have multiple inputs. For example, <code>COALESCE(a.amount, b.amount)</code> references both columns, while a constant such as <code>1 AS version</code> has no source columns.</p>
        </>,
      },
      {
        id: 'unresolved-columns',
        title: 'Resolve ambiguous columns and wildcards',
        content: <>
          <p>With two joined tables, an unqualified <code>amount</code> can have more than one possible owner. Qualify each column with its relation alias so the trace can identify the source.</p>
          <SqlExample title="Qualify columns from both sides of a join" sql={ambiguityExample} />
          <p>Open <strong>Schema</strong> in the SQL editor and paste or import a JSON object such as <code>{'{"sales.orders":["id","amount","discount"]}'}</code>. Match the source label on the graph and list its columns in order. QLineage uses these lists to expand simple <code>SELECT *</code> and <code>alias.*</code> projections and to resolve unqualified references with a single matching input. The schema stays with the saved query in this browser.</p>
          <p><strong>Partially resolved</strong> means the inspector found some inputs and flags the ones that need more context. <strong>Unresolved</strong> lists the reasoning for the selected expression. Expand <strong>Lineage analysis</strong> to inspect resolution across projections. Select a result column to review the value sources in each UNION branch. Choose <strong>All dependencies</strong> to highlight filter, join and window inputs on the graph.</p>
        </>,
      },
    ],
    related: ['schema-catalog', 'sql-lineage', 'cte-lineage'],
  },
  'cte-lineage': {
    intro: 'A common table expression (CTE) names an intermediate query in a WITH clause. A subquery nests a SELECT inside another statement. QLineage shows how both pass data to later parts of the query.',
    sections: [
      {
        id: 'chained-ctes',
        title: 'Follow a chain of CTEs',
        content: <>
          <SqlExample title="Filter and aggregate paid orders" sql={cteExample} />
          <p>Visualize the query and read from <code>sales.orders</code> to <code>paid_orders</code>, then <code>customer_totals</code> and FINAL OUTPUT. The first CTE filters rows. The second groups them and projects <code>total_paid</code>. Select the second CTE and choose <strong>Trace dependencies</strong> to highlight that dependency chain.</p>
          <p>CTEs have statement scope. Give each CTE a distinct name and use <code>name AS (...)</code>. A source table referenced by a CTE still appears as its own upstream node.</p>
        </>,
      },
      {
        id: 'subqueries',
        title: 'Inspect a nested SELECT',
        content: <>
          <SqlExample title="Aggregate paid orders inside a FROM subquery" sql={subqueryExample} />
          <p>The outer query reads from the subquery aliased as <code>totals</code>. Select its node to see the inner SQL and projected fields. A nested query in a filter, such as <code>WHERE EXISTS (...)</code>, can appear as a filter dependency because it affects which rows the enclosing query keeps.</p>
        </>,
      },
      {
        id: 'recursive-ctes',
        title: 'Recognize a recursive CTE',
        content: <>
          <SqlExample title="Traverse an employee hierarchy" sql={recursiveExample} />
          <p>The anchor SELECT chooses employees without a manager. The recursive SELECT joins <code>employees</code> to the current <code>team</code> rows to find the next level. QLineage marks the self-reference on the CTE. Test termination and cycle handling in your database when working with real hierarchical data.</p>
          <p><a href="https://www.postgresql.org/docs/current/queries-with.html">PostgreSQL documentation on WITH and recursive queries</a></p>
        </>,
      },
    ],
    related: ['sql-lineage', 'column-lineage', 'sql-support'],
  },
  'sql-joins': {
    intro: 'A join edge shows how one query input connects to another. The join type controls which rows can survive, and the join condition determines which rows match.',
    sections: [
      {
        id: 'inspect-a-join',
        title: 'Inspect a join and its keys',
        content: <>
          <SqlExample title="Match orders to refunds with a LEFT JOIN" sql={joinExample} />
          <p>Visualize the query and select FINAL OUTPUT. Look for <strong>Join conditions</strong> in the inspector to review <code>o.order_id = r.order_id</code>. A join written as <code>USING (order_id)</code> names a shared key directly.</p>
          <p>A LEFT JOIN keeps each left-side row. For orders with no matching refund, right-side fields are null. An INNER JOIN keeps matched pairs. For an order with multiple refunds, either join can produce multiple rows for that order.</p>
          <p><a href="https://www.postgresql.org/docs/current/queries-table-expressions.html#QUERIES-JOIN">PostgreSQL documentation on joined tables</a></p>
        </>,
      },
      {
        id: 'debug-row-changes',
        title: 'Debug missing or duplicated rows',
        content: <>
          <ul>
            <li><strong>Missing orders.</strong> Check whether LEFT JOIN became INNER JOIN. A <code>WHERE</code> condition such as <code>r.refund_amount &gt; 0</code> also removes the null-extended rows.</li>
            <li><strong>Duplicate orders.</strong> Check how many rows on the right match each key. Aggregate refunds to the desired grain before joining if you need one row per order.</li>
            <li><strong>Inflated totals.</strong> Check the join keys and the row grain before aggregating. Some relationships need multiple columns, such as both <code>tenant_id</code> and <code>order_id</code>.</li>
          </ul>
          <p>The graph identifies the join to investigate. Use sample data or warehouse checks to confirm uniqueness, null handling, and the row counts you expect.</p>
        </>,
      },
      {
        id: 'compare-join-changes',
        title: 'Review a changed join before merging SQL',
        content: <p>In <Link href="/guide/compare-sql">SQL version comparison</Link>, use <strong>Relationships</strong> to check changes to the join type or condition. Then check <strong>Filters</strong> and <strong>Output columns</strong> for related changes that affect the final rows or values.</p>,
      },
    ],
    related: ['compare-sql', 'sql-lineage', 'column-lineage'],
  },
  'dbt-lineage': {
    intro: 'QLineage identifies dbt model and source references from the SQL you paste. Use it to inspect one model’s CTEs, joins, and output expressions before making a change.',
    sections: [
      {
        id: 'ref-and-source',
        title: 'Read ref() and source() dependencies',
        content: <>
          <p>In dbt, <code>ref()</code> references a resource such as another model, and <code>source()</code> names a source and table declared in the project. In this example the raw orders source feeds the <code>orders</code> CTE, while <code>dim_customers</code> contributes a customer segment.</p>
          <SqlExample title="A dbt model with a source and a model reference" sql={dbtExample} />
          <p>Visualize the SQL, select FINAL OUTPUT, and trace <code>segment</code> to the referenced customer model. Start with <code>order_id</code> to follow the other branch back through the orders CTE.</p>
          <p><a href="https://docs.getdbt.com/reference/dbt-jinja-functions/ref">dbt ref() reference</a> · <a href="https://docs.getdbt.com/reference/dbt-jinja-functions/source">dbt source() reference</a></p>
        </>,
      },
      {
        id: 'compiled-sql',
        title: 'When to use compiled SQL',
        content: <>
          <p>Paste model source SQL to keep simple ref and source names visible. If Jinja loops, macros, or environment-specific branches generate table names or SELECT expressions, use the compiled SQL for the target environment to see the resolved query. Compiled SQL often shows physical table names where the original model used dbt calls.</p>
          <p>To trace a column deeper than a referenced model, open that model’s definition separately. Its CTEs and transformations become visible when they are part of the submitted SQL.</p>
        </>,
      },
      {
        id: 'project-lineage',
        title: 'Use dbt artifacts for project-wide impact',
        content: <>
          <p>For all upstream and downstream resources in a dbt project, check the dbt graph or manifest. For actual warehouse types or expanded wildcard columns, check the catalog. Use QLineage for the query logic within the model you are reviewing.</p>
          <p><a href="https://docs.getdbt.com/reference/artifacts/manifest-json">dbt manifest documentation</a></p>
        </>,
      },
    ],
    related: ['column-lineage', 'cte-lineage', 'sql-support'],
  },
  'schema-catalog': {
    intro: 'A catalog shares table definitions between saved queries in this browser. Test a revision against their latest drafts before updating the shared definitions.',
    sections: [
      {
        id: 'start',
        title: 'Link queries to a catalog',
        content: <>
          <p>Open <strong>Schema → Schema Catalog</strong>. Choose Create catalog, enter a name and paste or import an ordered JSON schema. Choose <strong>Create and link</strong>. The first revision starts with this query.</p>
          <pre><code>{'{"orders":["id","amount"],"refunds":["id","fee"]}'}</code></pre>
          <p>Open another saved query, select the same catalog and choose <strong>Use catalog</strong>. Use search to find a table or column. Enter the exact source labels displayed in the graph. Each local definition replaces the full table in this query. Remove that entry in Schema to inherit the table again.</p>
        </>,
      },
      {
        id: 'preview',
        title: 'Test a rename or a column order change',
        content: <>
          <p>Try <code>SELECT amount AS revenue FROM orders</code> and <code>SELECT * FROM orders</code> in separate linked queries. Select the amount column, enter net_amount and choose Stage rename. You can also edit Catalog JSON directly. Confirm the rename in the dropdown when the additions and removals describe the same field. Choose <strong>Preview changes</strong>.</p>
          <p>Look for revenue in the first query and the wildcard output in the second. An added field can make an unqualified reference ambiguous. Reordering wildcard inputs can change positional UNION or INSERT mappings even if the column names are identical.</p>
          <p>Select a finding to open its SQL. Opening a query closes the preview. Paste the proposed schema again to rerun the review after editing.</p>
        </>,
      },
      {
        id: 'read',
        title: 'Read the impact report',
        content: <>
          <p>QLineage analyzes the active draft and the latest locally saved drafts linked to the selected catalog. It uses each query’s dialect and local overrides on both sides. Detected changes follow resolved lineage or a change in output order. Potential findings need a check of the reference or its position.</p>
          <p>Review required includes invalid drafts and unresolved dependencies. A query can have a detected change alongside unresolved references. Check dynamic SQL, incomplete schemas and warehouse-specific syntax in your database before a migration.</p>
        </>,
      },
      {
        id: 'apply',
        title: 'Apply and recover',
        content: <>
          <p><strong>Apply changes</strong> saves a new catalog revision locally. SQL text and warehouse tables stay under your control. Select an older revision, preview its effects, then apply it to make those definitions current again.</p>
          <p><Link href="/guide/sql-version-history">SQL history</Link> captures the effective schema at save time. Restore keeps differing table definitions as local overrides. Tables added to the catalog since then remain available.</p>
          <p><strong>Backup catalog</strong> includes revisions and all linked queries with SQL, notes and history. Import that JSON from the editor to create independent copies. Keep the file private. A workspace backup includes the current query and its catalog. Backup with history also includes the query’s versions.</p>
        </>,
      },
    ],
    related: ['column-lineage', 'sql-version-history', 'workspace-privacy'],
  },
  'sql-version-history': {
    intro: 'Keep a record of how a saved query evolves. Each version includes the SQL, dialect and source schema used to analyze it.',
    sections: [
      {
        id: 'save',
        title: 'Save a version',
        content: <>
          <p>Choose <strong>Save version</strong> or press Ctrl+S (⌘S on Mac) to capture a draft with an optional note. You can save work in progress, including SQL that still needs corrections.</p>
          <p>Successful visualization saves a version automatically when the SQL, dialect or schema differs from the latest version. Autosave updates the draft while you type. When you first open an older workspace, History recovers the last graph SQL and the draft if they differ.</p>
        </>,
      },
      {
        id: 'review',
        title: 'Review two versions',
        content: <>
          <p>Open <strong>History</strong>, select a baseline and choose another version or the current draft. Choose <strong>Compare versions</strong> to see which outputs may change. Each side uses its own saved schema and dialect.</p>
          <p>Use <strong>SQL diff</strong> to inspect line edits, including drafts with validation errors. <strong>Graph diff</strong> shows upstream and downstream relations. Select a node or connection to inspect the SQL on each side. See the <Link href="/guide/compare-sql">comparison example</Link> for row and column impacts.</p>
        </>,
      },
      {
        id: 'restore',
        title: 'Restore a previous calculation',
        content: <p>Preview the SQL and confirm <strong>Restore</strong>. QLineage saves a changed draft before adding the restored version to the timeline. It resets the layout and rebuilds the graph for valid SQL. Correct any validation errors in restored drafts and choose Visualize.</p>,
      },
      {
        id: 'storage',
        title: 'Manage browser storage and backups',
        content: <>
          <p>History keeps the newest 50 unpinned automatic versions per query. Pin a version to keep it during cleanup. Manual versions and restores remain until deleted. Deleting a query removes its history.</p>
          <p>Use <strong>Backup with history</strong> in History before clearing browser storage or switching devices. This file includes earlier SQL, notes and schemas. Import the JSON using <strong>Import file</strong> to create a separate query. The graph menu also offers a backup of the current draft alone.</p>
        </>,
      },
    ],
    related: ['compare-sql', 'workspace-privacy', 'column-lineage'],
  },
  'compare-sql': {
    intro: 'Compare two SQL versions by the dependencies and expressions they change. This is useful in code reviews when a small change to a filter or join can alter a metric.',
    sections: [
      {
        id: 'saved-versions',
        title: 'Start from history',
        content: <p>From <Link href="/guide/sql-version-history">History</Link>, choose a baseline and a target. Open Compare versions for impact analysis, switch to SQL diff for the exact edits, or select Graph diff to review dependencies.</p>,
      },
      {
        id: 'run-comparison',
        title: 'Compare a baseline and a revision',
        content: <>
          <ol>
            <li>Open the workspace and choose <strong>Compare</strong> in the editor.</li>
            <li>Paste the original query into <strong>Baseline SQL</strong> and the revision into <strong>New SQL</strong>. Use <strong>Use workspace SQL</strong> if the revised version is already in the editor.</li>
            <li>Choose <strong>Compare versions</strong>. Correct any reported validation errors and compare again.</li>
          </ol>
          <SqlExample title="Baseline SQL" sql={baselineExample} />
          <SqlExample title="Revised SQL" sql={revisionExample} />
        </>,
      },
      {
        id: 'read-the-diff',
        title: 'Read the change summary',
        content: <>
          <ul>
            <li><strong>Potential row impact</strong> lists both <code>order_id</code> and <code>net_revenue</code>. The revised filter and join may change which orders appear, even though the expression for <code>order_id</code> stays the same.</li>
            <li><strong>Filters</strong> shows the change from paid orders to paid or settled orders.</li>
            <li><strong>Relationships</strong> shows the change from LEFT JOIN to INNER JOIN, while the key still matches <code>order_id</code>.</li>
            <li><strong>Output columns</strong> shows how <code>net_revenue</code> now subtracts the refund amount. The output name stays the same.</li>
            <li><strong>Affected output columns</strong> shows where an upstream expression or input changed for a final column with the same expression. Expand a column to read the dependency path and the before-and-after values.</li>
            <li><strong>Nodes</strong> shows added, removed, or changed lineage nodes when the compared queries change their graph structure or node details.</li>
          </ul>
          <p>Read the reason beside each change. For a filter in a CTE, follow its path to the final query. A change in an unused CTE can appear in the diff without a path to the result.</p>
        </>,
      },
      {
        id: 'row-impact',
        title: 'Which changes can affect a metric?',
        content: <>
          <p>Suppose both versions calculate <code>SUM(amount) AS revenue</code>. A new <code>WHERE</code> condition can change the orders included in the sum. A different join can repeat an order. Either change can affect revenue without editing the calculation.</p>
          <p><strong>Row selection and ordering</strong> covers grouping, duplicate removal, set operations, sorting and limits. Changing <code>ORDER BY</code> alone changes the sort order. With <code>LIMIT 10</code> it can also change which ten rows appear.</p>
          <p>In a window function, changing <code>PARTITION BY</code> can change a rank or running total. Look for <strong>Window definition changed</strong> on the relevant calculation. Review <code>QUALIFY</code> for filters applied after window calculations.</p>
          <p>QLineage does not run SQL. A potential impact is a reason to check row counts and totals on the same test data. Incomplete lineage can hide changes.</p>
        </>,
      },
    ],
    related: ['sql-joins', 'column-lineage', 'workspace-privacy'],
  },
  'sql-support': {
    intro: 'QLineage works with SELECT-based analytics SQL. Use this reference to check which dependencies the graph can infer and what to try when a query or column is unresolved.',
    sections: [
      {
        id: 'supported-patterns',
        title: 'Which SQL patterns can QLineage visualize?',
        content: <>
          <p>QLineage recognizes common SELECT syntax used in PostgreSQL, BigQuery, Snowflake, Redshift, and Databricks, along with simple dbt references. Use your warehouse or dbt compiler to validate dialect-specific extensions and generated SQL.</p>
          <div className="guide-table" tabIndex={0} aria-label="Supported SQL patterns">
            <table>
              <thead><tr><th scope="col">Pattern</th><th scope="col">What to look for</th></tr></thead>
              <tbody>
                <tr><th scope="row">Sources and aliases</th><td>Source nodes for tables named in FROM and JOIN. Qualify columns with aliases when multiple relations are in scope.</td></tr>
                <tr><th scope="row">CTEs and subqueries</th><td>Intermediate nodes and their inputs, including self-references for recognized recursive CTEs.</td></tr>
                <tr><th scope="row">Joins and filter subqueries</th><td>Relationships between inputs and consumers. Inspect ON or USING clauses for detected join keys.</td></tr>
                <tr><th scope="row">Output expressions</th><td>Projected fields and traceable column inputs in common expressions.</td></tr>
                <tr><th scope="row">Set operations</th><td>Relation-level dependencies for common set queries. Check the separate SELECT branches for per-column inputs.</td></tr>
                <tr><th scope="row">dbt references</th><td>Model and source nodes for recognizable ref() and source() calls.</td></tr>
              </tbody>
            </table>
          </div>
        </>,
      },
      {
        id: 'fix-empty-graph',
        title: 'Why is a graph empty or incomplete?',
        content: <>
          <ol>
            <li>Enter a SELECT query or separate statements with semicolons and choose <strong>Visualize</strong>. If the editor reports invalid SQL, check the first message for missing parentheses, a dangling comma, a duplicate CTE name, or a missing ON or USING clause.</li>
            <li>If the graph shows <strong>Partial lineage</strong>, expand it to see which query blocks contain dependencies QLineage could not map.</li>
            <li>For a long query, test a smaller SELECT with its FROM clause and add CTEs or joins back one at a time.</li>
            <li>Use CREATE TEMP TABLE AS SELECT followed by a query that reads the table to trace a script. For dynamic SQL or stored procedures, supply the expanded statements. Review MERGE, UPDATE and DELETE conditions and branches manually.</li>
            <li>Use <strong>Fit</strong> if the graph has nodes outside the current viewport. Search for a known node name to center it.</li>
          </ol>
        </>,
      },
      {
        id: 'schema-and-types',
        title: 'What does a SELECT * warning mean?',
        content: <>
          <p>A wildcard expands according to the schema. Add the relation’s columns in <strong>Schema</strong> to trace a simple wildcard. With schema information, you can also check EXCEPT, EXCLUDE, REPLACE and RENAME. A join with two inputs and USING can merge the shared keys. A query can still be visualized when validation passes.</p>
          <p>If a column is still unresolved, <Link href="/guide/column-lineage#unresolved-columns">check for ambiguous inputs</Link> and qualify the column with its relation alias.</p>
        </>,
      },
    ],
    related: ['cte-lineage', 'dbt-lineage', 'column-lineage'],
  },
  'workspace-privacy': {
    intro: 'QLineage analyzes pasted or imported SQL in the browser, with no database credentials required. Save a JSON backup when you need to move or restore an editable workspace.',
    sections: [
      {
        id: 'browser-storage',
        title: 'Where is my SQL saved?',
        content: <>
          <p>Saved queries live in IndexedDB for this site in your browser profile. Each query includes its name, draft SQL, last visualized SQL, graph layout, and optional schema. Your theme preference is stored separately in localStorage.</p>
          <p>Choose the query name in the SQL editor to switch, create, or rename a query. Wait for <strong>Saved locally</strong> before closing the page, and download a backup to move a query to a different device or profile.</p>
        </>,
      },
      {
        id: 'backup-and-restore',
        title: 'Back up or restore a workspace',
        content: <>
          <ol>
            <li>Open the <strong>⋯</strong> menu above the graph and choose <strong>Download workspace backup</strong> to save the current query’s JSON snapshot, including its schema.</li>
            <li>To restore it, open the query you want to replace, then choose <strong>Import file</strong> in the SQL editor and select the JSON file. You can also create a blank query before importing to keep both versions.</li>
            <li>For a new query from a file, import a <code>.sql</code> file instead.</li>
          </ol>
          <p>The JSON backup contains the SQL text. Handle it as you would the original query when sending or storing the file.</p>
        </>,
      },
      {
        id: 'export-and-share',
        title: 'What can I export or share?',
        content: <>
          <p>Open the <strong>⋯</strong> menu to export the graph as SVG, PNG, or JPG. SVG works well for scalable diagrams, while PNG and JPG are images for documents and reviews. Check the exported labels for sensitive identifiers before sharing.</p>
          <p>Choose <strong>Share QLineage</strong> in the same menu to share the public landing page link. To share editable SQL and graph positions, send a JSON backup through your team’s approved channel.</p>
        </>,
      },
    ],
    related: ['sql-lineage', 'sql-support', 'compare-sql'],
  },
};
