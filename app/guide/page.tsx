import Link from 'next/link';
import { pageMetadata } from '../lib/site-url';
import './guide.css';

export const metadata = pageMetadata(
  '/guide',
  'SQL Lineage Guide | QLineage',
  'Learn how to visualize SQL dependencies, trace columns through CTEs and dbt models, and review joins with QLineage.',
);

export default function Guide() {
  return (
    <div className="guide-page">
      <a className="skip-link" href="#guide">Skip to the guide</a>
      <header className="guide-banner">
        <div>
          <div className="brand">
            <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>
            <strong>QLineage</strong>
          </div>
          <Link href="/" prefetch={false}>Open SQL workspace</Link>
        </div>
      </header>
      <main className="guide-article" id="guide" tabIndex={-1}>
        <h1>SQL lineage guide</h1>
        <p className="guide-intro">Learn how to map SQL dependencies, follow columns to their sources, and review query changes in QLineage.</p>
        <nav aria-label="On this page">
          <ul>
            <li><a href="#overview">Overview</a></li>
            <li><a href="#features">Features</a></li>
            <li><a href="#use-cases">Use cases</a></li>
            <li><a href="#sql-support">Supported SQL</a></li>
            <li><a href="#workflow">How it works</a></li>
            <li><a href="#privacy">Privacy</a></li>
            <li><a href="#limitations">Limitations</a></li>
            <li><a href="#faq">FAQ</a></li>
            <li><a href="#resources">Resources</a></li>
            <li><a href="#contact">Contact</a></li>
          </ul>
        </nav>
        <section id="overview" tabIndex={-1}>
          <h2>SQL lineage workspace</h2>
          <p>QLineage is a visual workspace designed for data teams to understand complex SQL queries before modifying them.</p>
          <ul className="guide-features-list">
            <li><strong>Visualize logic.</strong> Turn nested queries, CTEs, and joins into an interactive graph.</li>
            <li><strong>Trace dependencies.</strong> Follow a projected column back through its inputs.</li>
            <li><strong>Debug queries.</strong> Quickly spot unexpected joins, missing filters, or circular dependencies.</li>
          </ul>
          <p>Perfect for code reviews, incident investigations, and onboarding new team members.</p>
        </section>
        <section id="features" tabIndex={-1}>
          <h2>Explore dependencies and columns</h2>
          <p>QLineage maps each stage of your query to an interactive node.</p>
          <div className="feature-grid">
            <div className="feature-card">
              <strong>Deep Inspection</strong>
              <span>Select any node to view its referenced columns, upstream inputs, and downstream consumers.</span>
            </div>
            <div className="feature-card">
              <strong>Join Analysis</strong>
              <span>Review exact join conditions and connected keys between datasets.</span>
            </div>
            <div className="feature-card">
              <strong>Dialect Support</strong>
              <span>Recognizes CTEs, subqueries, and dbt models across Snowflake, BigQuery, Redshift, and PostgreSQL.</span>
            </div>
          </div>
        </section>
        <section id="use-cases" tabIndex={-1}>
          <h2>Use lineage during everyday data work</h2>
          <p>Lineage is useful whenever a small SQL change might affect a larger reporting chain. Before renaming a field, review its downstream consumers and the joins that carry it into the final output. During an incident, begin with the incorrect metric and work upstream to identify the source or transformation most likely to explain the result. Migration teams can compare the visible dependency chain with their warehouse inventory before moving models between platforms. Reviewers can also use an exported graph beside a pull request, giving everyone a shared picture of the proposed logic instead of asking each person to reconstruct the query mentally.</p>
        </section>
        <section id="sql-support" tabIndex={-1}>
          <h2>Understand supported SQL patterns</h2>
          <p>QLineage focuses on structural analysis rather than executing statements. It recognizes common SELECT queries, table references, aliases, nested subqueries, common table expressions, recursive CTEs, joins, filters, projections, and dbt-style model or source references. The visualizer is designed to be helpful across popular analytics dialects, although exact vendor syntax can vary. A parsed graph describes relationships found in the submitted text; it does not contact Snowflake, BigQuery, Redshift, Databricks, PostgreSQL, or another warehouse to retrieve metadata. When column types depend on a database schema, the inspector reports that uncertainty rather than presenting a guessed type as authoritative.</p>
        </section>
        <section id="workflow" tabIndex={-1}>
          <h2>From SQL text to a readable graph</h2>
          <ol className="workflow-steps">
            <li>
              <strong>Input your SQL</strong>
              <span>Paste your query or upload a .sql file into the left editor panel.</span>
            </li>
            <li>
              <strong>Visualize</strong>
              <span>Click the &quot;Visualize&quot; button or press <code>Cmd/Ctrl + Enter</code> to generate the dependency graph.</span>
            </li>
            <li>
              <strong>Explore the graph</strong>
              <span>Use Tab to focus a node and Enter to inspect it. The inspector shows the node’s columns and dependencies. Use Fit to bring the full graph into view.</span>
            </li>
            <li>
              <strong>Export the graph</strong>
              <span>Export the graph as an SVG, PNG, or JPG for documentation and code reviews.</span>
            </li>
          </ol>
        </section>
        <section id="privacy" tabIndex={-1}>
          <h2>Review queries without a database connection</h2>
          <p>The workspace analyzes pasted and imported SQL directly in the browser. It does not require database credentials, open a connection to a production warehouse, or execute the query against live data. Importing a file reads its text so the visualizer can build the graph; the original file remains under the control of the browser session. This makes QLineage suitable for exploring query structure when direct warehouse access is unnecessary or inappropriate. Teams should still follow their own security policies: remove secrets, personal data, and sensitive literal values before sharing screenshots or exported diagrams with people who should not see the original logic.</p>
        </section>
        <section id="limitations" tabIndex={-1}>
          <h2>Know when to verify the result</h2>
          <p>A lineage graph is an aid for understanding code, not a replacement for a warehouse compiler, query plan, schema catalog, or production test. Dynamically generated SQL, stored procedures, macros with runtime branches, temporary objects, unusual vendor extensions, and references resolved outside the submitted text may not be fully represented. Inferred columns can also be incomplete when a query uses a wildcard or depends on metadata that is not present. Use the graph to locate important relationships, then confirm high-risk changes with the database engine, dbt manifest, catalog, automated tests, and code owners responsible for the affected models.</p>
        </section>
        <section id="faq" tabIndex={-1}>
          <h2>Common questions about QLineage</h2>
          <p>You do not need an account or database connection to inspect a query in the workspace. Start with a complete SELECT statement for the clearest graph, although individual CTE chains and partial analytical queries can still be useful. If the result is empty, check the validation message and confirm that the input contains a recognizable source and projection. If a node appears incomplete, inspect its SQL preview and remember that schema-dependent fields may require external metadata. Use the search box to locate a relation in a large graph, the inspector to review its inputs, and the export menu when you need a durable visual for documentation or discussion.</p>
        </section>
        <section id="resources" tabIndex={-1}>
          <h2>Learn the SQL patterns behind the graph</h2>
          <p>For deeper context, read the official <a href="https://docs.getdbt.com/docs/build/sql-models">dbt guide to SQL models</a> or the <a href="https://www.postgresql.org/docs/current/queries-with.html">PostgreSQL guide to WITH queries</a>. These references explain two of the core patterns represented in a lineage graph. QLineage complements those resources by showing how the pieces of a specific query connect, helping reviewers identify unexpected dependencies, risky joins, and transformation stages that deserve closer testing.</p>
        </section>
        <section id="contact" tabIndex={-1}>
          <h2>Let&apos;s make QLineage more useful</h2>
          <p>Have a suggestion, a feature request, feedback from your data team, or a partnership idea? Send it over. I read every message.</p>
          <a className="contact-email" href="mailto:vebrisatriadi@gmail.com?subject=QLineage%20inquiry">vebrisatriadi@gmail.com</a>
          <p className="contact-note">Please include a short description of your use case so I can understand the context quickly.</p>
        </section>
      </main>
    </div>
  );
}
