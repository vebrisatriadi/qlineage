'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { kindLabel } from '../lib/lineage-types';
import type { FlowNode } from '../lib/lineage-types';

type NodeSearchProps = {
  query: string;
  results: FlowNode[];
  disabled: boolean;
  onChange: (query: string) => void;
  onSelect: (node: FlowNode) => void;
};

export function NodeSearch({ query, results, disabled, onChange, onSelect }: NodeSearchProps) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const activeOption = useRef<HTMLLIElement>(null);
  const expanded = !disabled && open && Boolean(query.trim());

  useEffect(() => {
    activeOption.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, expanded]);

  function choose(node: FlowNode) {
    setOpen(false);
    setActiveIndex(-1);
    onSelect(node);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !query.trim()) return;

    if (event.key === 'Escape' && expanded) {
      event.preventDefault();
      setOpen(false);
      setActiveIndex(-1);
    } else if (results.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      setOpen(true);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((index) => index < 0
        ? (step === 1 ? 0 : results.length - 1)
        : (index + step + results.length) % results.length);
    } else if (event.key === 'Enter' && expanded) {
      const node = results[activeIndex] ?? results[0];
      if (node) {
        event.preventDefault();
        choose(node);
      }
    }
  }

  return (
    <div className="node-search">
      <label className="search">
        <span aria-hidden="true">⌕</span>
        <input
          value={query}
          placeholder="Find a node…"
          aria-label="Find a lineage node"
          role="combobox"
          aria-expanded={expanded}
          aria-autocomplete="list"
          aria-controls={expanded ? listId : undefined}
          aria-activedescendant={expanded && results[activeIndex] ? listId + '-' + activeIndex : undefined}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          onFocus={() => { setOpen(true); setActiveIndex(-1); }}
          onBlur={() => setOpen(false)}
          onChange={(event) => {
            onChange(event.target.value);
            setOpen(true);
            setActiveIndex(-1);
          }}
          onKeyDown={handleKeyDown}
        />
      </label>
      {expanded && (
        <div className="node-search-results">
          <ul id={listId} role="listbox" aria-label="Matching lineage nodes" hidden={!results.length}>
            {results.map((node, index) => (
              <li
                key={node.id}
                id={listId + '-' + index}
                ref={index === activeIndex ? activeOption : undefined}
                role="option"
                aria-selected={index === activeIndex}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(node)}
              >
                <strong>{node.label}</strong>
                <small>{kindLabel[node.kind]}</small>
              </li>
            ))}
          </ul>
          {!results.length && <p role="status">No matching nodes.</p>}
        </div>
      )}
    </div>
  );
}
