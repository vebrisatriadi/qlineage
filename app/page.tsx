import Link from 'next/link';
import { exampleSql } from './lib/example-sql';
import { pageMetadata, siteUrl } from './lib/site-url';
import './landing.css';

export const metadata = pageMetadata(
  '/',
  'QLineage | Free SQL Lineage Visualizer',
  'QLineage is a free SQL lineage visualizer for SQL queries and dbt models. Trace tables and columns through CTEs and joins, or compare SQL versions in your browser.',
);

const homepageUrl = new URL('/', siteUrl);
const websiteId = homepageUrl.href + '#website';

const structuredData = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'WebSite',
      '@id': websiteId,
      name: 'QLineage',
      alternateName: homepageUrl.hostname,
      url: homepageUrl.href,
    },
    {
      '@type': 'SoftwareApplication',
      '@id': homepageUrl.href + '#application',
      name: 'QLineage',
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Any',
      description: metadata.description,
      url: new URL('/app', siteUrl).href,
      isPartOf: { '@id': websiteId },
      offers: {
        '@type': 'Offer',
        price: '0',
        priceCurrency: 'USD',
      },
      featureList: [
        'SQL lineage visualization',
        'dbt model and source detection',
        'CTE and subquery mapping',
        'Join and column relationship detection',
        'SQL version history and comparison',
        'Shared schema catalog and schema impact analysis',
      ],
    },
  ],
};

export default function Home() {
  return (
    <div className="landing">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData).replace(/</g, '\\u003c') }}
      />
      <a className="skip-link" href="#main-content">Skip to content</a>
      <header className="landing-header">
        <div className="landing-wrap">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>
            <strong>QLineage</strong>
          </div>
          <nav aria-label="Main navigation">
            <Link href="/guide" prefetch={false}>Guide</Link>
            <Link className="landing-button landing-button-secondary" href="/app" prefetch={false}>Open workspace</Link>
          </nav>
        </div>
      </header>

      <main id="main-content" tabIndex={-1}>
        <section className="landing-hero landing-wrap" aria-labelledby="hero-title">
          <div className="landing-hero-copy">
            <h1 id="hero-title">QLineage SQL lineage visualizer</h1>
            <p>Turn SQL queries and dbt models into interactive graphs in your browser. Trace tables and columns through CTEs and joins to the final output.</p>
            <div className="landing-hero-actions" id="workspace">
              <Link className="landing-button landing-button-primary" href="/app" prefetch={false}>Open workspace</Link>
              <a href="#example">See the example</a>
            </div>
          </div>

          <figure className="landing-figure">
            <div className="landing-diagram" aria-hidden="true">
              <div className="landing-diagram-head">Net revenue by customer</div>
              <div className="landing-diagram-grid">
                <div className="landing-node landing-node-source landing-orders">
                  <span>Source</span>
                  <code>sales.orders</code>
                </div>
                <div className="landing-node landing-node-source landing-refunds">
                  <span>Source</span>
                  <code>sales.refunds</code>
                </div>
                <div className="landing-node landing-node-cte landing-paid">
                  <span>CTE</span>
                  <code>paid_orders</code>
                </div>
                <div className="landing-node landing-node-cte landing-totals">
                  <span>CTE</span>
                  <code>refunds_by_customer</code>
                </div>
                <div className="landing-node landing-node-output">
                  <span>Final output</span>
                  <code>customer_id</code>
                  <code>net_revenue</code>
                </div>
              </div>
            </div>
            <figcaption>Paid orders and refunds flow through two CTEs into the net revenue calculation.</figcaption>
          </figure>
        </section>

        <section className="landing-example" id="example" tabIndex={-1} aria-labelledby="example-title">
          <div className="landing-wrap landing-example-layout">
            <div>
              <h2 id="example-title">Follow an output column back to its sources</h2>
              <p>In this query, <code>net_revenue</code> subtracts refunds from gross revenue. Select it in the workspace to trace the expression through both CTEs to <code>sales.orders</code> and <code>sales.refunds</code>.</p>
              <p>To load the same query, select <strong>Try an example</strong> in an empty workspace.</p>
              <Link href="/guide/column-lineage" prefetch={false}>Read the column lineage guide</Link>
            </div>
            <div className="landing-code">
              <div id="example-code-label">Example SQL</div>
              <pre tabIndex={0} aria-labelledby="example-code-label"><code>{exampleSql}</code></pre>
            </div>
          </div>
        </section>

        <section className="landing-features landing-wrap" aria-labelledby="features-title">
          <h2 id="features-title">Review SQL changes in context</h2>
          <ul>
            <li>
              <h3><Link href="/guide/sql-lineage" prefetch={false}>Inspect dependencies</Link></h3>
              <p>Select a node to see its columns, join conditions, and SQL definition.</p>
            </li>
            <li>
              <h3><Link href="/guide/schema-catalog" prefetch={false}>Preview schema changes</Link></h3>
              <p>Check a column rename across saved queries and follow the affected outputs back to SQL.</p>
            </li>
            <li>
              <h3><Link href="/guide/compare-sql" prefetch={false}>Compare SQL versions</Link></h3>
              <p>Save a query in <Link href="/guide/sql-version-history" prefetch={false}>version history</Link>, compare edits and trace their impact on output columns.</p>
            </li>
            <li>
              <h3><Link href="/guide/workspace-privacy" prefetch={false}>Keep SQL in your browser</Link></h3>
              <p>QLineage analyzes SQL locally. You can paste a query or import a file without connecting to a warehouse.</p>
            </li>
          </ul>
        </section>
      </main>

      <footer className="landing-footer">
        <div className="landing-wrap">
          <strong>QLineage</strong>
          <nav aria-label="Footer">
            <Link href="/guide#privacy" prefetch={false}>Privacy</Link>
            <Link href="/guide#contact" prefetch={false}>Contact</Link>
            <Link href="/app" prefetch={false}>Open workspace</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
