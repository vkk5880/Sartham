import { useState } from 'react';

interface PluginRpc {
  call(action: string, payload?: unknown): Promise<unknown>;
}

/** Admin UI rendered inside the Door 3 sandboxed iframe. It talks to the CMS only through `rpc`. */
export function HelloWorldPanel({ rpc }: { rpc: PluginRpc }) {
  const [status, setStatus] = useState('idle');
  return (
    <div className="p-4">
      <h2 className="text-lg font-semibold">Hello World plugin</h2>
      <button
        type="button"
        className="mt-3 rounded border px-3 py-1"
        onClick={() => {
          setStatus('sending');
          rpc.call('notify', { message: 'Hello from the sandbox' }).then(
            () => setStatus('sent'),
            () => setStatus('denied'),
          );
        }}
      >
        Say hello
      </button>
      <p className="mt-2 text-sm">Status: {status}</p>
    </div>
  );
}

export default HelloWorldPanel;
