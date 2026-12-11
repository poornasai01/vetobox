import { useBackendHealth } from "./hooks/useBackendHealth";

const healthIndicators = {
  checking: {
    label: "Connecting to backend...",
    color: "bg-amber-400",
  },
  connected: {
    label: "Backend connected",
    color: "bg-emerald-400",
  },
  unavailable: {
    label: "Backend unavailable",
    color: "bg-red-400",
  },
} as const;

function App() {
  const health = useBackendHealth();
  const indicator = healthIndicators[health];

  return (
    <main className="flex min-h-screen items-center justify-center px-6">
      <section className="max-w-xl text-center">
        <p className="mb-4 text-sm font-medium tracking-widest text-indigo-400">
          AGENT INFRASTRUCTURE
        </p>

        <h1 className="text-5xl font-semibold tracking-tight text-slate-100">
          VetoBox
        </h1>

        <p className="mt-5 text-xl text-slate-300">
          Let agents act. Keep humans in control.
        </p>

        <p className="mt-4 text-sm leading-relaxed text-slate-500">
          Code-mode MCP gateway and mid-script governance sandbox.
        </p>

        <div
  role="status"
  className="mt-8 inline-flex items-center gap-2 rounded-full border border-slate-800 px-4 py-2 text-sm text-slate-400"
>
  <span
    className={`h-2 w-2 rounded-full ${indicator.color}`}
  />
  {indicator.label}
</div>
      </section>
    </main>
  );
}

export default App;