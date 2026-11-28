import type { Metadata } from 'next';

const productionSiteUrl = 'https://qlineage.app';

export const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || productionSiteUrl).replace(/\/$/, '');

export function pageMetadata(path: string, title: string, description: string): Metadata {
  const url = path === '/' ? siteUrl : new URL(path, siteUrl).href;
  const image = {
    url: '/og.png',
    width: 1200,
    height: 630,
    alt: 'QLineage workspace showing a SQL query and its lineage graph',
  };

  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      title,
      description,
      url,
      type: 'website',
      siteName: 'QLineage',
      locale: 'en_US',
      images: [image],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [{ url: image.url, alt: image.alt }],
    },
  };
}
