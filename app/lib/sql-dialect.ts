export const sqlDialectLabels = {
  generic: 'Generic SQL',
  bigquery: 'BigQuery',
  clickhouse: 'ClickHouse',
  databricks: 'Databricks',
  postgresql: 'PostgreSQL',
  redshift: 'Redshift',
  snowflake: 'Snowflake',
} as const;

export type SqlDialect = keyof typeof sqlDialectLabels;

export const defaultSqlDialect: SqlDialect = 'generic';

export function isSqlDialect(value: unknown): value is SqlDialect {
  return typeof value === 'string' && Object.hasOwn(sqlDialectLabels, value);
}
