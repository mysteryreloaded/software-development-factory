import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentStatus } from '../shared/types.ts';
import { createDemoBackend } from './demo.ts';
import { Swarm } from './swarm.ts';
import { clearMachineTmp, emptyMachineTrash, machineDir, machineTmp } from './workspace.ts';

// When the office empties agents' temp folders (#126): the demo's fake sessions, but real temp folders.

const REPO = 'demo-co/pixel-todo';
const QA = '0b0e0f58-0000-4000-8000-00000000000a';
const DEV = '0b0e0f58-0000-4000-8000-00000000000d';

interface TestAgent {
  id: string;
  machine: string;
  status: AgentStatus;
  sessionId: string | null;
  tmpSession?: string | null;
  branch: string | null;
  task: 'issue' | 'qa' | 'fix' | null;
  startedAt: number | null;
  endedAt: number | null;
}
type Internals = {
  state: { settings: { trimIdleDesksMin: number }; agents: TestAgent[]; qa: object[] };
  agentRt: Map<string, { session: unknown; terminal: unknown }>;
  hireAgent(repoId: string, opts: object): { id: string };
  repo(id: string): object;
  prepare(a: TestAgent, repo: object, base: object, branch: string): Promise<object | null>;
  onFinished(a: TestAgent, repo: object, result: object): Promise<void>;
  trimIdleDesks(): Promise<void>;
  postMessage(from: string, text: string): void;
};

const machines: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const m of machines.splice(0)) await fs.rm(machineDir(m), { recursive: true, force: true });
});

async function office() {
  const backend = createDemoBackend();
  Object.assign(backend.machines, { clearTmp: clearMachineTmp, emptyTrash: emptyMachineTrash });
  const swarm = new Swarm(backend);
  await swarm.connectRepo(REPO, { autoAssign: false });
  const office = swarm as unknown as Internals;
  const { id } = office.hireAgent(REPO, {});
  const a = office.state.agents.find((x) => x.id === id)!;
  machines.push(a.machine);
  // The builder of an open PR who has just tested someone else's.
  Object.assign(a, { status: 'done', task: 'qa', sessionId: QA, tmpSession: QA, branch: 'swarm/qa', startedAt: Date.now() - 2000, endedAt: Date.now() - 1000 });
  office.state.qa.push({ repoId: REPO, prNumber: 900, status: 'queued', devAgentId: id, devSessionId: DEV, devSessionAt: Date.now() - 3_600_000 });
  const tmp = machineTmp(a.machine);
  const put = async (rel: string) => {
    await fs.mkdir(path.dirname(path.join(tmp, rel)), { recursive: true });
    await fs.writeFile(path.join(tmp, rel), 'x');
  };
  await put(`claude-1000/w/${QA}/scratchpad/toolkit`);
  await put(`claude-1000/w/${DEV}/scratchpad/plan`);
  await put('attachments/spec.pdf');
  await put('profile/Cookies');
  const left = async () => {
    const files = await fs.readdir(tmp, { recursive: true, withFileTypes: true });
    return files.filter((f) => f.isFile()).map((f) => f.name).sort();
  };
  const messages: string[] = [];
  office.postMessage = (_from, text) => void messages.push(text);
  return { office, a, left, messages };
}
const ALL = ['Cookies', 'plan', 'spec.pdf', 'toolkit'];
const KEPT = ['plan', 'spec.pdf'];

describe("agents' temp folders", () => {
  it('are emptied before the next task, so also for an agent who never sits idle', async () => {
    const { office: o, a, left } = await office();
    Object.assign(a, { status: 'preparing', task: 'issue', sessionId: null });
    expect(await o.prepare(a, o.repo(REPO), {}, 'swarm/issue-1-ada')).not.toBeNull();
    expect(await left()).toEqual(KEPT);
  });

  it('are emptied a few seconds after a session ends', async () => {
    const { office: o, a, left } = await office();
    a.status = 'working';
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await o.onFinished(a, o.repo(REPO), { ok: true, text: '', errors: [], costUsd: 0, turns: 1 });
    const settle = timers.mock.calls.find(([, ms]) => ms === 5000)![0] as () => void;
    if (a.status === 'working') a.status = 'done';
    settle();
    await vi.waitFor(async () => expect(await left()).toEqual(KEPT));
  });

  it('lose nothing while a session runs or a CLI is open at its prompt', async () => {
    const { office: o, a, left } = await office();
    const rt = o.agentRt.get(a.id)!;
    rt.session = { stop: () => undefined };
    await o.trimIdleDesks();
    expect(await left()).toEqual(ALL);
    rt.session = null;
    const terminal = rt.terminal;
    rt.terminal = { live: true };
    await o.trimIdleDesks();
    expect(await left()).toEqual(ALL);
    rt.terminal = terminal;
    await o.trimIdleDesks();
    expect(await left()).toEqual(KEPT);
  });

  it('are emptied with "free idle desks" off too, and only a lot of it rings the phone', async () => {
    const { office: o, a, left, messages } = await office();
    o.state.settings.trimIdleDesksMin = 0;
    await o.trimIdleDesks();
    expect(await left()).toEqual(KEPT);
    expect(messages).toEqual([]);
    // Freed since, and not reported yet.
    (o as unknown as { tmpFreed: Map<string, number> }).tmpFreed.set(a.id, 3 * 2 ** 30);
    await o.trimIdleDesks();
    await o.trimIdleDesks();
    expect(messages).toEqual(['🧹 Freed 3.0 GB from 1 idle desk (all of it old temporary files)']);
  });
});
