import { bindEvidenceSink, notifyEvidence } from '../../runtime/src/evidenceChannel.js';

const mode = process.argv[2];
if (mode === 'bare') {
  await notifyEvidence({ runId: '00000000-0000-4000-8000-000000000001', seq: 1, toolCallId: 'c', tool: 't', contentHash: 'ab', items: [], writes: [] });
  process.exit(0);
}
if (mode === 'twice') {
  bindEvidenceSink(async () => undefined);
  try {
    bindEvidenceSink(async () => undefined);
    process.exit(1);
  } catch (error) {
    if (error instanceof Error && error.message === 'EVIDENCE_SINK_BOUND') process.exit(0);
    process.exit(1);
  }
}
process.exit(1);
