// Snapshot of benchmarks/schema-context.json, SHA-256:
// f130f399be461d74eedb52fad2d54f182b827cb777c8d9b25e9d2f2fea98fd61
const baseline = 3766;
const primitives = 577;
const scenarios = [
  {
    "name": "refund",
    "structured": 3058,
    "complete": 5675
  },
  {
    "name": "deletion",
    "structured": 3060,
    "complete": 5668
  },
  {
    "name": "notification",
    "structured": 3063,
    "complete": 5671
  }
];
const reduction = (value: number) => ((1 - value / baseline) * 100).toFixed(2);

export function BenchmarkResults() {
  return (
    <section className="benchmark-results" aria-label="Measured schema context">
      <h2>Measured schema context</h2>
      <p>Reproducible reference-token benchmark · o200k_base · 12 registered tools</p>
      <div className="benchmark-metrics">
        <div><strong>{reduction(primitives)}%</strong><span>Upfront schema reduction</span></div>
        <div><strong>12 → 3</strong><span>Exposed tool definitions</span></div>
        <div><strong>{(baseline - primitives).toLocaleString()}</strong><span>Fewer upfront schema tokens</span></div>
      </div>
      <div className="benchmark-bars">
        <div>Full catalog <strong>{baseline.toLocaleString()} tokens</strong><progress max={baseline} value={baseline} aria-label="Full catalog tokens" /></div>
        <div>Code-mode primitives <strong>{primitives.toLocaleString()} tokens</strong><progress max={baseline} value={primitives} aria-label="Code-mode primitive tokens" /></div>
      </div>
      <h3>Context after one discovery call</h3>
      <div className="benchmark-table-scroll">
        <table>
          <thead><tr><th>Scenario</th><th>Structured context</th><th>Complete response context</th></tr></thead>
          <tbody>{scenarios.map(row => (
            <tr key={row.name}>
              <th scope="row">{row.name}</th>
              <td>{row.structured.toLocaleString()} ({reduction(row.structured)}% less)</td>
              <td>{row.complete.toLocaleString()} ({(-Number(reduction(row.complete))).toFixed(2)}% more)</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p>Both columns include primitive schemas and the discovery request. The complete response includes text and structured representations. The comparison baseline is {baseline.toLocaleString()} tokens.</p>
      <p>These are separately encoded compact JSON components, not end-to-end task tokens, Claude billing tokens, latency or cost savings. The direct catalog is a hypothetical MCP representation of actual registered schemas.</p>
      <p>Reproduce from backend: <code>npx tsx scripts/schema-benchmark.mjs</code>. Raw results: <code>benchmarks/schema-context.json</code>.</p>
    </section>
  );
}
