// The worker the page hands its Poseidon and Groth16 work to (pool/work.ts).

import "../polyfills";

import { Job, JobResult, fetchProvingArtifacts, perform } from "./work";

interface Incoming {
  id: number;
  job: Job;
}

type Outgoing = { id: number; result: JobResult } | { id: number; error: string };

self.onmessage = async (event: MessageEvent<Incoming>) => {
  const { id, job } = event.data;
  try {
    const result = await perform(job, fetchProvingArtifacts);
    reply({ id, result });
  } catch (err) {
    // Errors don't survive a postMessage, so only the message crosses.
    reply({ id, error: err instanceof Error ? err.message : String(err) });
  }
};

function reply(message: Outgoing): void {
  (self as unknown as Worker).postMessage(message);
}
