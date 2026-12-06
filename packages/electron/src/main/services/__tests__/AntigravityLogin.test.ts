// @vitest-environment node
import { spawn } from 'node:child_process';
import { expect, it } from 'vitest';
import { AntigravityLogin } from '../AntigravityLogin';

const link = 'https://accounts.google.com/o/oauth2/auth?state=test';

function launchLoginFixture() {
  return spawn(process.execPath, ['-e', `
    process.stdout.write("Open this link: ");
    process.stderr.write("https://accounts.google.com/o/oauth2/");
    setImmediate(() => process.stderr.write("auth?state=test\\n"));
    let response = "";
    process.stdin.setEncoding("utf8").on("data", (chunk) => { response += chunk; });
    process.stdin.on("end", () => { process.exitCode = response === "valid-code\\n" ? 0 : 1; });
  `], { stdio: 'pipe' });
}

it('relays the CLI link and sends the code only to the matching sign-in process', async () => {
  const service = new AntigravityLogin(launchLoginFixture);
  const challenge = await service.start(1, 'agy');
  expect(challenge.url).toBe(link);
  await expect(service.finish(2, challenge.id, 'valid-code')).rejects.toThrow('no longer active');
  await expect(service.finish(1, 'wrong-id', 'valid-code')).rejects.toThrow('no longer active');
  expect(service.signedInAt).toBe(0);

  await service.finish(1, challenge.id, 'valid-code');
  expect(service.signedInAt).toBeGreaterThan(0);
  await expect(service.finish(1, challenge.id, 'valid-code')).rejects.toThrow('no longer active');
});

it('keeps browser-session sign-ins apart from desktop windows', async () => {
  const service = new AntigravityLogin(launchLoginFixture);
  const challenge = await service.start('session-1', 'agy');
  await expect(service.finish(1, challenge.id, 'valid-code')).rejects.toThrow('no longer active');
  await service.finish('session-1', challenge.id, 'valid-code');
});

it('allows a new sign-in after the CLI rejects a code', async () => {
  const service = new AntigravityLogin(launchLoginFixture);
  const failed = await service.start(1, 'agy');
  await expect(service.finish(1, failed.id, 'invalid-code')).rejects.toThrow('sign-in failed');
  expect(service.signedInAt).toBe(0);
  const replacement = await service.start(1, 'agy');
  expect(replacement.id).not.toBe(failed.id);
  await service.finish(1, replacement.id, 'valid-code');
});
