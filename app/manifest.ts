import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'QLineage, Lineage Visualizer',
    short_name: 'QLineage',
    description: 'Visualize SQL, dbt, CTE, subquery, join, and column lineage in an interactive graph.',
    id: '/',
    start_url: '/app',
    scope: '/',
    display: 'standalone',
    background_color: '#f7f8f5',
    theme_color: '#254c38',
    icons: [
      {
        src: '/favicon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
      },
      {
        src: '/apple-touch-icon.png',
        sizes: '180x180',
        type: 'image/png',
      },
    ],
  };
}
