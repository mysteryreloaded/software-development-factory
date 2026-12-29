import fs from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMachineTmp, emptyMachineTrash, machineDir, machineTmp, type TmpKeep } from './workspace.ts';

// Emptying a machine's temp folder between sessions (#126), on real files under the tests' SWARM_HOME.

const OLD = '0b0e0f58-0000-4000-8000-000000000001';
const DEV = '0b0e0f58-0000-4000-8000-000000000002';
const NOTHING: TmpKeep = { sessions: [], loose: false, attachmentsSince: Infinity };
const always = () => true;

let n = 0;
let machine = '';
let tmp = '';
beforeEach(async () => {
  machine = `tmp-test-${++n}`;
  tmp = machineTmp(machine);
  await fs.mkdir(tmp, { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(machineDir(machine), { recursive: true, force: true });
});

const put = async (rel: string, content = 'x'.repeat(100)) => {
  await fs.mkdir(path.dirname(path.join(tmp, rel)), { recursive: true });
  await fs.writeFile(path.join(tmp, rel), content);
};
const has = (rel: string, base = tmp) => fs.lstat(path.join(base, rel)).then(() => true, () => false);
const trash = () => fs.readdir(path.join(machineDir(machine), 'trash')).catch(() => []);

describe('clearMachineTmp', () => {
  it('moves out everything finished sessions left, and deletes it', async () => {
    await put(`claude-1000/-work-app/${OLD}/scratchpad/toolkit/node_modules/a.js`);
    await put('playwright-profile/Default/Cache');
    await put('notes.txt');
    expect(await clearMachineTmp(machine, () => NOTHING, always)).toEqual({ moved: 3, skipped: [] });
    expect(await fs.readdir(tmp)).toEqual([]);
    expect(await emptyMachineTrash(machine)).toEqual({ freed: 300, left: 0 });
    expect(await trash()).toEqual([]);
    expect(await emptyMachineTrash(machine)).toEqual({ freed: 0, left: 0 });
  });

  it("keeps a resumable session's scratch folder, and the loose files only while it was the last session", async () => {
    await put(`claude-1000/-work-app/${DEV}/scratchpad/plan.md`);
    await put(`claude-1000/-work-app/${OLD}/scratchpad/junk`);
    await put('claude-1000/shared/cache.json');
    await put('build.log');
    await clearMachineTmp(machine, () => ({ ...NOTHING, sessions: [DEV], loose: true }), always);
    expect(await has(`claude-1000/-work-app/${DEV}/scratchpad/plan.md`)).toBe(true);
    expect(await has(`claude-1000/-work-app/${OLD}`)).toBe(false);
    expect(await has('claude-1000/shared/cache.json')).toBe(true);
    expect(await has('build.log')).toBe(true);

    await clearMachineTmp(machine, () => ({ ...NOTHING, sessions: [DEV] }), always);
    expect(await has(`claude-1000/-work-app/${DEV}/scratchpad/plan.md`)).toBe(true);
    expect(await fs.readdir(tmp)).toEqual(['claude-1000']);
    expect(await fs.readdir(path.join(tmp, 'claude-1000'))).toEqual(['-work-app']);
  });

  it('keeps attachments until they are old, also a copy of an old file', async () => {
    await put('attachments/a-spec.pdf');
    await fs.utimes(path.join(tmp, 'attachments/a-spec.pdf'), 1000, 1000);
    await clearMachineTmp(machine, () => ({ ...NOTHING, attachmentsSince: Date.now() - 60_000 }), always);
    expect(await has('attachments/a-spec.pdf')).toBe(true);
    await clearMachineTmp(machine, () => NOTHING, always);
    expect(await has('attachments/a-spec.pdf')).toBe(false);
  });

  it('leaves the folder alone while a session uses it', async () => {
    await put('profile/Cookies');
    expect(await clearMachineTmp(machine, () => NOTHING, () => false)).toBeNull();
    expect(await has('profile/Cookies')).toBe(true);
  });

  it('stops at once when a task starts during the clean-up: all its files stay', async () => {
    for (let i = 0; i < 500; i++) await put(`old-${i}`);
    let started = false;
    const cleaning = clearMachineTmp(machine, () => NOTHING, () => !started);
    while (!(await trash()).length) await new Promise((r) => setImmediate(r));
    started = true; // as startAgentSession does, synchronously
    const left = await fs.readdir(tmp);
    await put('new-session/file');
    await cleaning;
    expect(left.length).toBeGreaterThan(0);
    expect((await fs.readdir(tmp)).sort()).toEqual([...left, 'new-session'].sort());
    await emptyMachineTrash(machine);
    expect(await has('new-session/file')).toBe(true);
  });

  it('asks again what to keep as it goes', async () => {
    for (let i = 0; i < 150; i++) await put(`a-${i}`);
    await put(`claude/w/${DEV}/f`);
    let asked = 0;
    // The session becomes one to resume only after the clean-up began.
    await clearMachineTmp(machine, () => ({ ...NOTHING, sessions: asked++ ? [DEV] : [] }), always);
    expect(asked).toBeGreaterThan(1);
    expect(await has(`claude/w/${DEV}/f`)).toBe(true);
  });

  it('removes a link to a folder outside, not the folder', async () => {
    const outside = path.join(machineDir(machine), 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'keep.txt'), 'mine');
    await put(`claude-1000/w/${OLD}/f`);
    // Junctions need no special rights on Windows; elsewhere the type is ignored.
    for (const rel of ['link', `claude-1000/w/${OLD}/link`, 'claude-1000/link', 'claude-1']) await fs.symlink(outside, path.join(tmp, rel), 'junction');
    await clearMachineTmp(machine, () => NOTHING, always);
    await emptyMachineTrash(machine);
    expect(await fs.readdir(tmp)).toEqual([]);
    expect(await trash()).toEqual([]);
    expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('mine');
  });

  it("removes what an earlier office left, and one locked folder doesn't stop the rest", async () => {
    const bin = path.join(machineDir(machine), 'trash', 'tmp-before');
    const other = path.join(machineDir(machine), 'trash', 'acme__app-123'); // trimDesk's own
    for (const d of [bin, other]) {
      await fs.mkdir(path.join(d, 'locked'), { recursive: true });
      await fs.writeFile(path.join(d, 'locked', 'f'), 'x'.repeat(10));
      await fs.writeFile(path.join(d, 'g'), 'x'.repeat(20));
    }
    const unlink = fs.unlink.bind(fs);
    const locked = vi.spyOn(fs, 'unlink').mockImplementation(async (p) => {
      if (String(p).includes('locked')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return unlink(p);
    });
    await put('leftover');
    await clearMachineTmp(machine, () => NOTHING, always);
    expect(await emptyMachineTrash(machine)).toEqual({ freed: 120, left: 10 });
    locked.mockRestore();
    expect(await emptyMachineTrash(machine)).toEqual({ freed: 10, left: 0 });
    expect(await trash()).toEqual(['acme__app-123']);
  });

  it('removes read-only folders', async () => {
    await put('cache/pkg/file');
    await fs.chmod(path.join(tmp, 'cache/pkg/file'), 0o400);
    await fs.chmod(path.join(tmp, 'cache/pkg'), 0o500);
    await fs.chmod(path.join(tmp, 'cache'), 0o500);
    expect(await clearMachineTmp(machine, () => NOTHING, always)).toEqual({ moved: 1, skipped: [] });
    expect(await emptyMachineTrash(machine)).toEqual({ freed: 100, left: 0 });
    expect(await trash()).toEqual([]);
  });

  // 100,000 files take a minute or more to create on a CI runner; TMP_FILES=100000 runs the full size.
  it('keeps the office responsive while it deletes a huge folder', { timeout: 600_000 }, async () => {
    const files = Number(process.env.TMP_FILES) || 5000;
    await fs.mkdir(path.join(tmp, 'flat'));
    for (let i = 0; i < files; i += 200) await Promise.all(Array.from({ length: 200 }, (_, j) => fs.writeFile(path.join(tmp, 'flat', `${i + j}`), 'x')));
    await clearMachineTmp(machine, () => NOTHING, always);
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    const t = Date.now();
    expect(await emptyMachineTrash(machine)).toEqual({ freed: files, left: 0 });
    delay.disable();
    if (process.env.TMP_FILES) console.log(`${files} files in ${Date.now() - t} ms, longest event loop delay ${Math.round(delay.max / 1e6)} ms`);
    expect(delay.max / 1e6).toBeLessThan(1000);
  });
});
