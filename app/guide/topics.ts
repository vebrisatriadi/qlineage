import { pageMetadata } from '../lib/site-url';

export const guideTopics = {
  'sql-lineage': {
    title: 'What is SQL lineage? Build a graph from a query',
    label: 'SQL lineage fundamentals',
    description: 'Learn what SQL lineage shows, how to read upstream and downstream dependencies, and how to visualize a query in QLineage.',
  },
  'column-lineage': {
    title: 'Column-level lineage in SQL',
    label: 'Column-level lineage',
    description: 'Trace an output column through aliases, expressions, joins, and CTEs. Learn how to resolve ambiguous columns and SELECT * warnings.',
  },
  'cte-lineage': {
    title: 'Visualize CTE and subquery dependencies',
    label: 'CTEs and subqueries',
    description: 'Follow dependencies across chained CTEs, nested SELECT queries, and recursive SQL with runnable examples.',
  },
  'sql-joins': {
    title: 'Visualize SQL joins and join keys',
    label: 'SQL joins and join keys',
    description: 'See how tables connect through SQL joins, inspect ON and USING clauses, and diagnose missing rows or unexpected duplicates.',
  },
  'dbt-lineage': {
    title: 'Visualize dbt model and source lineage',
    label: 'dbt model lineage',
    description: 'Map dbt ref() and source() calls, trace model columns, and understand when to use compiled SQL or the dbt manifest.',
  },
  'schema-catalog': {
    title: 'Preview schema changes across saved SQL queries',
    label: 'Schema Catalog and impact analysis',
    description: 'Share ordered source columns across local SQL queries. Check removals, renames, wildcard output and positional writes before applying a schema revision.',
  },
  'sql-version-history': {
    title: 'Save, compare, and restore SQL versions',
    label: 'SQL version history',
    description: 'Keep local SQL history per query, review text and lineage changes, restore a previous draft, and transfer versions using a JSON backup.',
  },
  'compare-sql': {
    title: 'Compare SQL query versions',
    label: 'SQL version comparison',
    description: 'Compare two SQL queries by their filters, joins, output expressions, and dependencies with a worked example.',
  },
  'sql-support': {
    title: 'Supported SQL patterns and troubleshooting',
    label: 'SQL support and troubleshooting',
    description: 'Check which SQL patterns QLineage recognizes and troubleshoot empty graphs, duplicate CTE names, wildcard warnings, and unresolved columns.',
  },
  'workspace-privacy': {
    title: 'How QLineage stores, backs up, and exports SQL',
    label: 'Privacy, backups, and exports',
    description: 'Learn where QLineage stores your SQL, how to restore a workspace from JSON, and what the graph export and share actions contain.',
  },
} as const;

export type GuideTopic = keyof typeof guideTopics;
export const guideSlugs = Object.keys(guideTopics) as GuideTopic[];

export function guidePath(topic: GuideTopic) {
  return `/guide/${topic}`;
}

export function guideArticleMetadata(topic: GuideTopic) {
  const { title, description } = guideTopics[topic];
  const metadata = pageMetadata(guidePath(topic), title + ' | QLineage', description);
  return { ...metadata, openGraph: { ...metadata.openGraph, type: 'article' as const } };
}
