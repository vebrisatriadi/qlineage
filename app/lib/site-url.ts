import type { Metadata } from 'next';

const productionSiteUrl = 'https://qlineage.app';
const productionHostname = new URL(productionSiteUrl).hostname;
const workerHostname = 'qlineage.qlineage.workers.dev';

export const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || productionSiteUrl).replace(/\/$/, '');

export function productionRedirect(requestUrl: URL) {
  const { hostname, protocol, pathname, search } = requestUrl;
  if (hostname !== workerHostname && !(hostname === productionHostname && protocol === 'http:')) return null;

  const target = new URL(productionSiteUrl);
  target.pathname = pathname;
  target.search = search;
  return target;
}

export function isWorkerPreview(hostname: string) {
  return hostname.endsWith(`-${workerHostname}`);
}

export function pageMetadata(path: string, title: string, description: string): Metadata {
  const url = new URL(path, siteUrl).href;
  const image = {
    url: '/og.png',
    width: 1200,
    height: 630,
    alt: 'QLineage wordmark with an illustrated dependency graph',
  };

  return {
    title,
    description,
    alternates: { canonical: url },
    robots: {
      'max-image-preview': 'large',
    },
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
