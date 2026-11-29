import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWorkerPreview, pageMetadata, productionRedirect, siteUrl } from '../app/lib/site-url.ts';

test('homepage metadata uses the root URL consistently', () => {
  const metadata = pageMetadata('/', 'QLineage', 'Visualize SQL lineage');
  assert.equal(metadata.alternates.canonical, new URL('/', siteUrl).href);
  assert.equal(metadata.openGraph.url, metadata.alternates.canonical);
});

test('production redirects preserve paths and query parameters on the canonical host', () => {
  for (const origin of ['http://qlineage.app', 'https://qlineage.qlineage.workers.dev']) {
    const requested = new URL('/guide/sql-lineage?ref=directory', origin);
    assert.equal(productionRedirect(requested).href, 'https://qlineage.app/guide/sql-lineage?ref=directory');
  }
  assert.equal(productionRedirect(new URL('https://qlineage.app/')), null);
  assert.equal(productionRedirect(new URL('http://localhost:5173/')), null);
});

test('version previews can be tested without becoming alternate index targets', () => {
  const preview = new URL('https://1234abcd-qlineage.qlineage.workers.dev/');
  assert.equal(productionRedirect(preview), null);
  assert.equal(isWorkerPreview(preview.hostname), true);
  assert.equal(isWorkerPreview('qlineage.qlineage.workers.dev'), false);
  assert.equal(isWorkerPreview('qlineage.app'), false);
});
