import type { MetadataRoute } from 'next';
import { guidePath, guideSlugs } from './guide/topics';
import { siteUrl } from './lib/site-url';

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: new URL('/', siteUrl).href },
    { url: new URL('/app', siteUrl).href },
    { url: new URL('/guide', siteUrl).href },
    ...guideSlugs.map((topic) => ({ url: new URL(guidePath(topic), siteUrl).href })),
  ];
}
