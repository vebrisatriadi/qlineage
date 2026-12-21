import assert from 'node:assert/strict';
import { compareSqlVersions } from '../app/lib/lineage-comparison.ts';
import { parseSql, validateSql } from '../app/lib/sql-parser.ts';

const iterations = 5;
const scenarios = [
  { ctes: 5, columns: 20 },
  { ctes: 10, columns: 100 },
  { ctes: 10, columns: 200 },
  { ctes: 10, columns: 500 },
  { ctes: 100, columns: 5 },
];

function fixture({ ctes, columns }) {
  const fields = Array.from({ length: columns }, (_, i) => 'col_' + i).join(', ');
  const chain = Array.from({ length: ctes }, (_, i) => {
    const source = i === 0 ? 'orders' : 'q' + (i - 1);
    return `q${i} AS (SELECT ${fields} FROM ${source})`;
  });
  const baseline = `WITH ${chain.join(',\n')} SELECT ${fields} FROM q${ctes - 1}`;
  const revised = baseline.replace('SELECT col_0,', 'SELECT col_0 * 2 AS col_0,');
  return { baseline, revised };
}

function medianMs(operation) {
  operation(); // Warm up before collecting samples.
  const samples = Array.from({ length: iterations }, () => {
    const started = performance.now();
    operation();
    return performance.now() - started;
  });
  samples.sort((a, b) => a - b);
  return Number(samples[Math.floor(samples.length / 2)].toFixed(2));
}

console.log(`Lineage benchmark on Node ${process.version} (${process.platform}/${process.arch}), median of ${iterations} runs`);
console.table(scenarios.map((scenario) => {
  const { baseline, revised } = fixture(scenario);
  const { baselineErrors, nextErrors, comparison } = compareSqlVersions(baseline, revised);
  assert.deepEqual(baselineErrors, []);
  assert.deepEqual(nextErrors, []);
  assert.deepEqual(comparison?.affectedOutputs.map(({ label }) => label), ['col_0']);

  return {
    CTEs: scenario.ctes,
    'Columns per CTE': scenario.columns,
    'SQL bytes': Buffer.byteLength(baseline),
    'Validate + parse (ms)': medianMs(() => {
      validateSql(baseline);
      parseSql(baseline);
    }),
    'Compare (ms)': medianMs(() => compareSqlVersions(baseline, revised)),
  };
}));
