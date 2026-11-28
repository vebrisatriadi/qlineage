'use client';

import { useState } from 'react';

export function CopySql({ sql }: { sql: string }) {
  const [status, setStatus] = useState('');

  async function copy() {
    setStatus('');
    try {
      await navigator.clipboard.writeText(sql);
      setStatus('SQL copied.');
    } catch {
      setStatus('Could not copy. Select the SQL below and copy it.');
    }
  }

  return (
    <div className="guide-copy">
      <button type="button" onClick={copy}>Copy SQL</button>
      <span role="status">{status}</span>
    </div>
  );
}
