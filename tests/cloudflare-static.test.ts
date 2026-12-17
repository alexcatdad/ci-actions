import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workflow = Bun.YAML.parse(await Bun.file('.github/workflows/cloudflare-static-deploy.yml').text()) as any;
const job = workflow.jobs.publish;

test('only trusted main runs publish the caller artifact', () => {
  expect(job.if).toContain("github.ref == 'refs/heads/main'");
  expect(job.if).toContain('["push","schedule","workflow_dispatch"]');
  expect(job.permissions).toEqual({ contents: 'write' });
  expect(job.steps[0].with.path).toBe('public');
  expect(job.steps[1].run).toContain('--force-with-lease=');
});

test('publish replaces deploy with one static snapshot and skips stale sources', () => {
  const root = mkdtempSync(join(tmpdir(), 'static-test-'));
  try {
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null' } });
      if (result.exitCode) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git('init', '-b', 'main', 'site.git');
    const remote = (...args: string[]) => git('-C', 'site.git', ...args);
    remote('-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'source');
    const sha = remote('rev-parse', 'main');
    const publish = (name: string, source = sha, oversized = false) => {
      const cwd = join(root, name);
      mkdirSync(join(cwd, 'public'), { recursive: true });
      const html = join(cwd, 'public/index.html');
      writeFileSync(html, name);
      if (oversized) truncateSync(html, 26214401);
      return Bun.spawnSync(['bash', '-c', job.steps[1].run], {
        cwd, env: {
          PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GITHUB_SERVER_URL: root, GITHUB_REPOSITORY: 'site',
          GITHUB_SHA: source, GH_TOKEN: 'synthetic', WORKER: 'example-site',
          GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1',
        },
      }).exitCode;
    };
    expect(publish('first')).toBe(0);
    expect(publish('second')).toBe(0);
    expect(publish('old', 'stale')).toBe(0);
    expect(publish('large', sha, true)).not.toBe(0);
    expect(remote('rev-list', '--count', 'deploy')).toBe('1');
    expect(remote('show', 'deploy:public/index.html')).toBe('second');
    expect(JSON.parse(remote('show', 'deploy:wrangler.jsonc'))).toEqual({
      name: 'example-site', compatibility_date: '2026-12-01',
      workers_dev: true, assets: { directory: './public' },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
