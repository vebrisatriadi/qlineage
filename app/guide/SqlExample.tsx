import { CopySql } from './CopySql';

export function SqlExample({ title, sql }: { title: string; sql: string }) {
  return (
    <figure className="guide-code">
      <figcaption><strong>{title}</strong><CopySql sql={sql} /></figcaption>
      <pre tabIndex={0} aria-label={title}><code>{sql}</code></pre>
    </figure>
  );
}
