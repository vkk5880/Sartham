'use client';

import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

export const AI_BATCH_ENDPOINT = '/api/admin/ai/batch';
// Local copy: importing server modules (e.g. @/mastra) would pull server-only code into the client bundle.
export const AI_BATCH_WORKFLOWS = ['wpLexicalCleaner', 'seoNewsroom', 'aiLiveDesigner'] as const;

export interface AiBatchJobRow {
  id: string | number;
  status: string;
  attempts: number;
  workflowId: string | null;
  createdAt?: string;
}

export function AiBatchTriggerCard({ endpoint = AI_BATCH_ENDPOINT }: { endpoint?: string }) {
  const [workflowId, setWorkflowId] = React.useState<string>(AI_BATCH_WORKFLOWS[0]);
  const [inputText, setInputText] = React.useState('');
  const [jobs, setJobs] = React.useState<AiBatchJobRow[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);

  const [reloadKey, setReloadKey] = React.useState(0);
  const refresh = React.useCallback(() => setReloadKey((k) => k + 1), []);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(endpoint, { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { jobs?: AiBatchJobRow[] };
        if (!cancelled) setJobs(Array.isArray(data.jobs) ? data.jobs : []);
      } catch {
        /* list is best effort */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [endpoint, reloadKey]);

  const run = async () => {
    setMessage(null);
    let input: Record<string, unknown> | undefined;
    if (inputText.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(inputText);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
        input = parsed as Record<string, unknown>;
      } catch {
        setMessage('Input must be a JSON object.');
        return;
      }
    }
    setBusy(true);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workflowId, ...(input ? { input } : {}) }),
      });
      const data = (await res.json().catch(() => ({}))) as { jobId?: string | number; error?: string };
      setMessage(res.status === 202 ? `Queued job ${String(data.jobId)}.` : (data.error ?? 'Request failed.'));
      await refresh();
    } catch {
      setMessage('Request failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cms-admin-surface flex flex-col gap-3" data-slot="ai-batch-trigger-card">
      <h3>AI batch workflows</h3>
      <Select
        value={workflowId}
        items={AI_BATCH_WORKFLOWS.map((w) => ({ value: w, label: w }))}
        onValueChange={(next) => {
          if (typeof next === 'string') setWorkflowId(next);
        }}
      >
        <SelectTrigger aria-label="Workflow" className="min-w-56">
          <SelectValue placeholder="Select a workflow" />
        </SelectTrigger>
        <SelectContent>
          {AI_BATCH_WORKFLOWS.map((w) => (
            <SelectItem key={w} value={w}>
              {w}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <textarea
        aria-label="Workflow input (JSON, optional)"
        rows={4}
        value={inputText}
        onChange={(e) => setInputText(e.target.value)}
        placeholder='{"collection":"posts"}'
      />
      <div className="flex items-center gap-2">
        <Button type="button" onClick={() => void run()} disabled={busy}>
          Run
        </Button>
        {message ? <span role="status">{message}</span> : null}
      </div>
      <ul aria-label="Recent AI batch jobs">
        {jobs.map((j) => (
          <li key={String(j.id)}>
            #{String(j.id)} {j.workflowId ?? 'unknown'} <Badge>{j.status}</Badge> attempts: {j.attempts}
          </li>
        ))}
      </ul>
    </div>
  );
}
