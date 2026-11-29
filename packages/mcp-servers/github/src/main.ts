import { pathToFileURL } from 'node:url';
import { createPrivateKey } from 'node:crypto';
import { z } from 'zod';
import { startServer } from 'mcp-common/server';
import { createTaskServer } from 'mcp-common/tasks/server';
import { loadDeployment,readSecretFile,installShutdown } from 'mcp-common/config';
import { githubTaskTools,githubTools,githubWebhook,repoSchema } from './index.js';
import { createEvidenceRegistry } from '../../../context/src/evidence.js';
const schema=z.object({appId:z.string().regex(/^\d+$/),privateKeyFile:z.string().min(1),webhookSecretFile:z.string().min(1),tenants:z.record(z.string(),z.object({installationId:z.number().int().positive(),repositories:z.array(repoSchema).min(1)}).strict())}).strict();
export async function launchGithub(path:string){
 const deployment=await loadDeployment(path,9102);
 let tasks: ReturnType<typeof createTaskServer> | undefined;
 try{const config=schema.parse(deployment.provider);const secret=(await readSecretFile(config.webhookSecretFile)).toString();const privateKey=createPrivateKey(await readSecretFile(config.privateKeyFile));
  const githubConfig={appId:config.appId,privateKey,tenants:config.tenants};
  tasks=createTaskServer({pool:deployment.pool,cipher:deployment.cipher,journal:deployment.base.journal,serverName:'github'});
  const registry=createEvidenceRegistry(deployment.pool);const wired=githubWebhook(secret,async uri=>{await registry.markStaleUri(uri,'webhook');});
  const server=await startServer({...deployment.base,name:'github',tools:githubTools(githubConfig),taskTools:githubTaskTools(githubConfig,tasks),webhook:wired.webhook,onVerifiedWebhook:wired.onVerifiedWebhook});
  return {...server,async close(){await tasks?.close();await server.close();await deployment.pool.end();}};
 }catch{await tasks?.close();await deployment.pool.end();throw Error('MCP_START_FAILED');}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{const path=process.argv[2];if(!path)throw Error();const service=await launchGithub(path);installShutdown(()=>service.close());console.log(`GitHub MCP listening at ${service.url}`);}catch{console.error('MCP_START_FAILED');process.exitCode=1;}}
