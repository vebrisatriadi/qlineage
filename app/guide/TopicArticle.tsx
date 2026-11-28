import Link from 'next/link';
import { siteUrl } from '../lib/site-url';
import { articles } from './articles';
import { guidePath, guideTopics } from './topics';
import type { GuideTopic } from './topics';

export function TopicArticle({ topic }: { topic: GuideTopic }) {
  const { title, label } = guideTopics[topic];
  const article = articles[topic];
  const breadcrumbs = [
    { name: 'QLineage', path: '/' },
    { name: 'SQL lineage guide', path: '/guide' },
    { name: label, path: guidePath(topic) },
  ];
  const structuredData = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: breadcrumbs.map(({ name, path }, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name,
      item: new URL(path, siteUrl).href,
    })),
  };

  return (
    <main className="guide-wrap guide-document" id="guide" tabIndex={-1}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData).replace(/</g, '\\u003c') }}
      />
      <nav className="guide-breadcrumb" aria-label="Breadcrumb">
        <ol>
          <li><Link href="/" prefetch={false}>QLineage</Link></li>
          <li><Link href="/guide" prefetch={false}>SQL lineage guide</Link></li>
          <li aria-current="page">{label}</li>
        </ol>
      </nav>
      <article>
        <header className="guide-article-header">
          <h1>{title}</h1>
          <p className="guide-intro">{article.intro}</p>
        </header>
        <div className="guide-document-grid">
          <nav className="guide-contents" aria-labelledby="guide-contents-label">
            <p id="guide-contents-label">On this page</p>
            <ul>
              {article.sections.map(({ id, title: heading }) => (
                <li key={id}><a href={'#' + id}>{heading}</a></li>
              ))}
            </ul>
          </nav>
          <div className="guide-prose">
            {article.sections.map(({ id, title: heading, content }) => (
              <section key={id} id={id} tabIndex={-1} aria-labelledby={id + '-title'}>
                <h2 id={id + '-title'}>{heading}</h2>
                {content}
              </section>
            ))}
            <section className="guide-article-end" aria-labelledby="related-title">
              <Link className="guide-action" href="/app" prefetch={false}>Open QLineage workspace</Link>
              <h2 id="related-title">Related guides</h2>
              <ul>
                {article.related.map((related) => (
                  <li key={related}><Link href={guidePath(related)} prefetch={false}>{guideTopics[related].label}</Link></li>
                ))}
              </ul>
            </section>
          </div>
        </div>
      </article>
    </main>
  );
}
