import { Bot, Database, Lock, ShieldCheck } from 'lucide-react';

export default function AboutPage() {
  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h1 className="text-2xl font-bold text-white">About SAFORA</h1>
        <p className="text-sm text-cyan-300/90 mt-1">Stay aware. Stay safe.</p>
      </div>

      <section className="rounded-xl border border-slate-800 bg-[#0a142b] p-6 space-y-3">
        <h2 className="text-base font-semibold text-white">Digital Trust &amp; Safety Mission</h2>
        <p className="text-sm text-slate-300 leading-relaxed">
          SAFORA helps ordinary people evaluate suspicious messages—such as fake job offers,
          unsolicited prize claims, urgent payment requests, and phishing alerts—without jumping to
          unsupported conclusions. Instead of a single opaque AI verdict, SAFORA uses a real
          multi-agent orchestrator where specialized agents investigate, verify evidence against
          deterministic backend tools, and critique each other before presenting a transparent final
          report.
        </p>
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        <section className="rounded-xl border border-slate-800 bg-[#0a142b] p-5 space-y-2.5">
          <div className="flex items-center gap-2 text-cyan-300">
            <Bot className="h-4 w-4" />
            <h3 className="text-sm font-semibold text-white">Three-Agent Pipeline</h3>
          </div>
          <ul className="space-y-1.5 text-xs text-slate-300 list-disc pl-4">
            <li>
              <strong>Detective</strong> extracts warning signals and exact supporting quotes.
            </li>
            <li>
              <strong>Evidence</strong> separates directly observed text from inferences and
              unverified claims using backend tool outputs.
            </li>
            <li>
              <strong>Guardian</strong> audits quality and safety, requesting up to 2 bounded
              revision rounds if claims lack text support or overstate certainty.
            </li>
          </ul>
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#0a142b] p-5 space-y-2.5">
          <div className="flex items-center gap-2 text-teal-300">
            <Database className="h-4 w-4" />
            <h3 className="text-sm font-semibold text-white">Real Allowlisted Tools</h3>
          </div>
          <ul className="space-y-1.5 text-xs text-slate-300 list-disc pl-4">
            <li>
              <code>analyzeMessageSignals</code> runs deterministic pattern detection across 10
              safety signal categories with explicit limitations.
            </li>
            <li>
              <code>lookupSafetyGuidance</code> searches a curated backend knowledge base with
              source attribution.
            </li>
            <li>Every tool call records input, actual output, duration, and status.</li>
          </ul>
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#0a142b] p-5 space-y-2.5">
          <div className="flex items-center gap-2 text-sky-300">
            <ShieldCheck className="h-4 w-4" />
            <h3 className="text-sm font-semibold text-white">Honest Limitations</h3>
          </div>
          <p className="text-xs text-slate-300 leading-relaxed">
            Text analysis cannot confirm sender identity, verify domain ownership, or prove fraud.
            AI models can still misread nuance or context. Always verify important claims directly
            through official websites, phone numbers, or trusted people.
          </p>
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#0a142b] p-5 space-y-2.5">
          <div className="flex items-center gap-2 text-cyan-300">
            <Lock className="h-4 w-4" />
            <h3 className="text-sm font-semibold text-white">Security &amp; Prompt Safety</h3>
          </div>
          <p className="text-xs text-slate-300 leading-relaxed">
            Submitted messages are wrapped strictly as untrusted data and never executed as code or
            agent instructions. API keys stay exclusively on the backend, and saved scan history
            stays locally in your browser.
          </p>
        </section>
      </div>
    </div>
  );
}
