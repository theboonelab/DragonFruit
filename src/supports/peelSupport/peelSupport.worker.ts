/** Peel-aware support worker shell; the body is `runPeelRequest`. */
import { runPeelRequest, type PeelWorkerRequest, type PeelWorkerResponse } from './peelSupport.worker.shared';

self.onmessage = (event: MessageEvent<PeelWorkerRequest>) => {
    const msg = event.data;
    if (!msg || msg.type !== 'run') return;
    self.postMessage({ type: 'started', requestId: msg.requestId } satisfies PeelWorkerResponse);
    let out: PeelWorkerResponse;
    try {
        out = {
            type: 'result',
            requestId: msg.requestId,
            result: runPeelRequest(msg.payload, (p) => {
                self.postMessage({ type: 'progress', requestId: msg.requestId, phase: p.phase, done: p.done, total: p.total } satisfies PeelWorkerResponse);
            }),
        };
    } catch (error) {
        out = {
            type: 'error',
            requestId: msg.requestId,
            error: error instanceof Error ? error.message : 'Unknown worker error',
            stack: error instanceof Error ? error.stack : undefined,
        };
    }
    self.postMessage(out);
};
