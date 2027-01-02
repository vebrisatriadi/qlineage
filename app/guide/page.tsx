import Link from 'next/link';
import { pageMetadata } from '../lib/site-url';
import { guidePath, guideTopics } from './topics';
import type { GuideTopic } from './topics';

export const metadata = pageMetadata(
  '/guide',
  'SQL Lineage Guide | QLineage',
  'Learn SQL lineage with examples. Map queries, trace individual columns, visualize dbt models and CTEs, and compare SQL versions in QLineage.',
);

const topicGroups = [
  {
    id: 'features',
    title: 'Understand your SQL',
    topics: ['sql-lineage', 'column-lineage', 'cte-lineage', 'sql-joins', 'dbt-lineage'],
  },
  {
    id: 'resources',
    title: 'Use the QLineage workspace',
    topics: ['schema-catalog', 'sql-version-history', 'compare-sql', 'sql-support', 'workspace-privacy'],
  },
] satisfies { id: string; title: string; topics: GuideTopic[] }[];

export default function Guide() {
  return (
    <main className="guide-wrap guide-home" id="guide" tabIndex={-1}>
      <header className="guide-home-header" id="overview" tabIndex={-1}>
        <h1>SQL lineage guide</h1>
        <p className="guide-intro">Find where a SQL result comes from. Follow examples for tables, columns, joins, CTEs, and dbt models, then apply the same steps to your own query.</p>
        <div className="guide-actions">
          <Link className="guide-action" href="/app" prefetch={false}>Open workspace</Link>
          <Link href="/guide/sql-lineage#visualize" prefetch={false}>Build your first graph</Link>
        </div>
      </header>

      {topicGroups.map(({ id, title, topics }) => (
        <section className="guide-topic-group" key={id} id={id} tabIndex={-1} aria-labelledby={id + '-title'}>
          <h2 id={id + '-title'}>{title}</h2>
          <ul className="guide-topic-list">
            {topics.map((topic) => (
              <li key={topic} id={topic === 'sql-support' ? 'sql-support' : undefined} tabIndex={topic === 'sql-support' ? -1 : undefined}>
                <h3><Link href={guidePath(topic)} prefetch={false}>{guideTopics[topic].label}</Link></h3>
                <p>{guideTopics[topic].description}</p>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <div className="guide-prose guide-home-details">
        <section id="workflow" tabIndex={-1}>
          <h2>How do I visualize a SQL query?</h2>
          <ol>
            <li>Paste SQL into the workspace or import a <code>.sql</code> file. An empty workspace also offers <strong>Try an example</strong>.</li>
            <li>Choose <strong>Visualize</strong>, then <strong>Fit</strong> to see the whole graph.</li>
            <li>Select a node to inspect dependencies, join conditions, and projected fields. You can use Tab to focus a node and Enter to open its inspector.</li>
          </ol>
          <h3 id="use-cases" tabIndex={-1}>Where should I start?</h3>
          <p>For an incorrect metric, <Link href="/guide/column-lineage">trace the output column</Link>. For missing or duplicated rows, <Link href="/guide/sql-joins">inspect the join keys and filters</Link>. For a pull request, <Link href="/guide/compare-sql">compare the two SQL versions</Link>.</p>
        </section>

        <section id="faq" tabIndex={-1}>
          <h2>Frequently asked questions</h2>
          <dl className="guide-faq">
            <div>
              <dt>What is the difference between table lineage and column lineage?</dt>
              <dd>Table lineage follows relationships between query inputs and outputs. Column lineage follows the fields used to calculate one output value. <Link href="/guide/column-lineage">Try a column trace through a CTE</Link>.</dd>
            </div>
            <div id="privacy" tabIndex={-1}>
              <dt>Do I need an account or a database connection?</dt>
              <dd>You can paste SQL directly into the free browser workspace. Analysis takes place in your browser. <Link href="/guide/workspace-privacy">See how QLineage stores and exports SQL</Link>.</dd>
            </div>
            <div>
              <dt>Can I visualize dbt SQL?</dt>
              <dd>QLineage can map recognizable <code>ref()</code> and <code>source()</code> calls in a model. Use compiled SQL when macros generate the query structure. <Link href="/guide/dbt-lineage">Explore the dbt example</Link>.</dd>
            </div>
            <div id="limitations" tabIndex={-1}>
              <dt>Why is a column marked unresolved?</dt>
              <dd>The input may be ambiguous, use a wildcard that needs schema metadata, or depend on a query pattern that needs extra context. <Link href="/guide/column-lineage#unresolved-columns">See how to qualify or expand the input</Link>.</dd>
            </div>
            <div>
              <dt>Can I export or share the graph?</dt>
              <dd>Export the graph as SVG, PNG, or JPG. Download a JSON backup if you need the editable workspace with its SQL and layout. <Link href="/guide/workspace-privacy#export-and-share">Read the export and sharing options</Link>.</dd>
            </div>
          </dl>
        </section>

        <section id="contact" tabIndex={-1}>
          <h2>Contact QLineage</h2>
          <p>For feedback or a parsing issue, send a short description and a small sanitized SQL example if you have one.</p>
          <a href="mailto:vebrisatriadi@gmail.com?subject=QLineage%20inquiry">Email QLineage</a>
        </section>
      </div>
    </main>
  );
}
