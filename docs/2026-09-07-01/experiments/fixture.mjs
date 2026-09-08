/* eslint-disable -- Isolated research probes intentionally use structural doubles and direct fixture access. */
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import Database from 'better-sqlite3';
import { schema } from '../../../src/store/schema.ts';
import { openDatabase } from '../../../src/store/database.ts';
import { Store } from '../../../src/store/store.ts';
import { EventBus } from '../../../src/runtime/events.ts';
import { CapabilityRegistry } from '../../../src/runtime/capabilities.ts';
import { ContextEngine } from '../../../src/runtime/context.ts';
import { Scheduler } from '../../../src/runtime/scheduler.ts';
import { CallRuntime } from '../../../src/runtime/calls.ts';
import { AgentRuntime } from '../../../src/runtime/agent.ts';
import { ArtifactStore } from '../../../src/runtime/artifacts.ts';
import { KernelAdapter, kernelCapabilities } from '../../../src/runtime/kernel-capabilities.ts';
import { resolveProfile } from '../../../src/runtime/profile.ts';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const repo = resolve(root, '../..');
export function config() { return parse(readFileSync(resolve(repo, 'config/lens.example.jsonc'), 'utf8')); }
export function fixture(name, options = {}) {
  const directory = resolve(root, 'experiments/data', name);
  mkdirSync(directory, { recursive: true });
  const cfg = config();
  cfg.roles.agent.providerRouting.retryMaxAttempts = 1;
  const snapshot = { current: { config: cfg, digest: 'research', metadataRevision: 1 } };
  const events = new EventBus('research', cfg.sse, () => 1);
  const database = options.disk ? openDatabase(directory, `state-${Date.now()}.db`) : new Database(':memory:');
  if (!options.disk) { database.exec(schema); database.prepare("INSERT INTO instance VALUES (1, 'research', 0, ?)").run(new Date().toISOString()); }
  const store = new Store(database, events, options.eventLog);
  const project = store.createProject(name, [directory]);
  const workspace = store.listWorkspaces(project.id)[0];
  const task = store.createTask(project.id, name);
  const session = store.createSession(project.id, task.id, name);
  const target = { platform: 'windows-x64', runtime: 'node' };
  const registry = new CapabilityRegistry(target);
  const profile = resolveProfile(cfg);
  const gateway = options.gateway ?? { resolve: () => ({ reference: 'openai/gpt-5', contextWindowTokens: 400000, profile, cacheSupported: false, programmaticToolCallingSupported: false }), async *stream() { yield { type: 'text', text: 'done' }; yield { type: 'end', reason: 'stop' }; } };
  const context = new ContextEngine(store, registry);
  const scheduler = new Scheduler(cfg.concurrency);
  const artifacts = new ArtifactStore(directory, 'artifacts', store, 'filesystem');
  const calls = new CallRuntime(store, registry, scheduler, artifacts, events);
  const agents = new AgentRuntime(store, snapshot, context, gateway, registry, calls, { review: async () => true }, events);
  const kernel = new KernelAdapter(store, registry, snapshot, (p, a) => agents.wake(p, a), (p, i, s) => agents.createSubagent(p, i, s));
  for (const cap of kernelCapabilities(kernel)) registry.register(cap);
  const agent = store.createAgent(project.id, { taskId: task.id, sessionId: session.id, workspaceId: workspace.id, name, model: 'openai/gpt-5', modelReasoningEffort: 'high', policyPreset: 'Write', capabilities: { system_echo: 'read_only' }, loadedCapabilities: ['system_echo'] });
  return { directory, cfg, snapshot, events, database, store, project, workspace, task, session, registry, profile, gateway, context, scheduler, artifacts, calls, agents, agent, async close() { await agents.close(); await calls.close(); scheduler.close(); events.close(); await store.close(); } };
}
export async function runTurn(f, text = 'test') {
  const queued = f.store.enqueueMessage(f.project.id, f.agent.id, text);
  const start = performance.now();
  f.agents.wake(f.project.id, f.agent.id);
  const deadline = Date.now() + 15000;
  while (f.store.getRun(f.project.id, queued.run.id).state !== 'TERMINAL') {
    if (Date.now() > deadline) throw new Error('Research turn deadline exceeded');
    await new Promise(r => setTimeout(r, 1));
  }
  await new Promise(r => setTimeout(r, 0));
  return { elapsedMs: performance.now() - start, run: f.store.getRun(f.project.id, queued.run.id) };
}
