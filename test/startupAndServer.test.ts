import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('MCP server startup safety', () => {
  it('starts up and serves open_panel in <2s without spawning any SSH connections', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-startup-'));
    const serverPath = path.resolve(process.cwd(), 'dist', 'server.mjs');
    const child = spawn('node', [serverPath, '--data-dir', tmpDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let buf = '';
    const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) rej(new Error(JSON.stringify(msg.error)));
          else res(msg.result);
        }
      }
    });

    let seq = 1;
    const rpc = (method: string, params: unknown) =>
      new Promise<any>((res, rej) => {
        const id = seq++;
        pending.set(id, { res, rej });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    try {
      const t0 = Date.now();
      await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'startup-test', version: '1.0' },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const openRes = await rpc('tools/call', { name: 'open_panel', arguments: {} });
      const elapsed = Date.now() - t0;

      expect(elapsed).toBeLessThan(2000);
      expect(openRes.structuredContent).toBeDefined();
      expect(Array.isArray(openRes.structuredContent.hosts)).toBe(true);
      expect(openRes.structuredContent.state.cacheMaxAgeDays).toBe(7);

      const t1 = Date.now();
      const secondOpen = await rpc('tools/call', { name: 'open_panel', arguments: {} });
      expect(Date.now() - t1).toBeLessThan(300);
      expect(secondOpen.structuredContent).toBeDefined();

      const resRead = await rpc('resources/read', { uri: 'ui://agy-ssh-relay/panel.html' });
      const html: string = resRead.contents?.[0]?.text ?? '';
      expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(210 * 1024);
      expect(html).toContain('id="downloadProgress"');
      expect(html).not.toContain('window.__INITIAL_PANEL_STATE__ = null;');
      const match = html.match(/window\.__INITIAL_PANEL_STATE__\s*=\s*(\{[\s\S]*?\});<\/script>/);
      expect(match).not.toBeNull();
      const hydrated = JSON.parse(match![1]);
      expect(Array.isArray(hydrated.hosts)).toBe(true);
      expect(hydrated.localAgy).toBeDefined();
    } finally {
      child.kill();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
