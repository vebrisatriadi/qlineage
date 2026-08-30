import type { Metadata } from 'next';
import { Geist, Geist_Mono } from 'next/font/google';
import './globals.css';

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, '');
const title = 'SQL Lineage Workspace | QLineage';
const description = 'Paste or upload SQL to visualize CTEs, subqueries, dbt models, sources, joins, and column relationships in an interactive lineage graph.';

const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
});

const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
});

export const metadata: Metadata = {
  metadataBase: siteUrl ? new URL(siteUrl) : undefined,
  title,
  description,
  applicationName: 'QLineage',
  category: 'developer tools',
  creator: 'QLineage',
  publisher: 'QLineage',
  alternates: siteUrl ? { canonical: '/' } : undefined,
  icons: {
    icon: [{ url: '/favicon.svg', type: 'image/svg+xml' }],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  manifest: '/manifest.webmanifest',
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-image-preview': 'large',
      'max-snippet': -1,
      'max-video-preview': -1,
    },
  },
  openGraph: {
    title,
    description,
    type: 'website',
    siteName: 'QLineage',
    locale: 'en_US',
    url: siteUrl || undefined,
    images: [{ url: '/og.png', width: 1200, height: 630, alt: 'QLineage SQL lineage visualizer' }],
  },
  twitter: {
    card: 'summary_large_image',
    title,
    description,
    images: ['/og.png'],
  },
};

const structuredData = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'WebSite',
      name: 'QLineage',
      ...(siteUrl ? { url: siteUrl } : {}),
      description,
    },
    {
      '@type': 'SoftwareApplication',
      name: 'QLineage',
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Any',
      description,
      ...(siteUrl ? { url: siteUrl } : {}),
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
        'dbt, Snowflake, Databricks, Redshift, and BigQuery SQL support',
      ],
    },
  ],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData).replace(/</g, '\\u003c') }}
        />
        {children}
      </body>
    </html>
  );
}
