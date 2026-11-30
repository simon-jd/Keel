import { readFile } from 'node:fs/promises';
import { buildSession, fixtureInput, type SessionFixture } from './sessionFixture.js';

const [file, mode, id] = process.argv.slice(2);
const config: SessionFixture = JSON.parse(await readFile(file!, 'utf8'));
const service = await buildSession(process.env.HF_TEST_DB!, config);
try {
  if (mode === 'cold') {
    await service.host.start();
    await service.host.sweep(new AbortController().signal);
  } else {
    const response = mode === 'start' ?
      await service.request('', 'POST', { agent: 'unit', profile: config.profile, input: fixtureInput }) :
      await service.request(
        '/' + id + '/' + mode, 'POST', mode === 'resume' ? { input: 'approved once' } : undefined);
    console.log(JSON.stringify({ status: response.status, body: await response.json() }));
  }
} finally {
  await service.close();
}
