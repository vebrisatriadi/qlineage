import Workspace from './Workspace';
import { pageMetadata, siteUrl } from './lib/site-url';

export const metadata = pageMetadata(
  '/',
  'SQL Lineage Visualizer for dbt | QLineage',
  'Visualize SQL lineage in your browser. Map tables, dbt models, CTEs, and joins, trace column dependencies, and compare SQL versions.',
);

const structuredData = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'WebSite',
      '@id': siteUrl + '/#website',
      name: 'QLineage',
      url: siteUrl,
    },
    {
      '@type': 'SoftwareApplication',
      '@id': siteUrl + '/#application',
      name: 'QLineage',
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Any',
      description: metadata.description,
      url: siteUrl,
      isPartOf: { '@id': siteUrl + '/#website' },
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
        'SQL version comparison',
      ],
    },
  ],
};

export default function Home() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData).replace(/</g, '\\u003c') }}
      />
      <Workspace />
    </>
  );
}
