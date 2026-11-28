import Link from 'next/link';
import type { ReactNode } from 'react';
import './guide.css';

export default function GuideLayout({ children }: { children: ReactNode }) {
  return (
    <div className="guide-page">
      <a className="skip-link" href="#guide">Skip to the guide</a>
      <header className="guide-banner">
        <div className="guide-wrap">
          <Link className="brand" href="/" prefetch={false}>
            <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>
            <strong>QLineage</strong>
          </Link>
          <nav aria-label="Main navigation">
            <Link href="/guide" prefetch={false}>Guide</Link>
            <Link className="guide-action" href="/app" prefetch={false}>Open workspace</Link>
          </nav>
        </div>
      </header>
      {children}
    </div>
  );
}
