import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { transient, untilAvailable } from '../src/native/availability';
import { HostedPresentations } from '../src/native/services';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** A service whose only slide cannot be read. */
function service(slide: () => unknown) {
  const calls: string[] = [];
  const client = new HostedPresentations(async <T>(path: string, options: RequestInit = {}) => {
    calls.push((options.method ?? 'GET') + ' ' + path);
    const part = new URL(path, 'https://fp.example').searchParams.get('part');
    return (part === 'meta' ? { slideIds: ['one'], assetIds: [] } : part ? slide() : { revision: 1, title: 'Deck', role: 'owner' }) as T;
  }, 'household', 'ana');
  const slides = () => calls.filter(call => call.includes('slide')).length;
  return { client, calls, slides };
}

it('ends with an error when the stored presentation cannot be read, and writes nothing', async () => {
  const { client, calls, slides } = service(() => null);
  const outcome = untilAvailable(() => client.load('deck'), () => true).then(() => 'opened', error => error);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(slides()).toBe(1);
  expect(await outcome).toBeInstanceOf(TypeError);
  expect(transient(await outcome)).toBe(false);
  expect(calls.every(call => call.startsWith('GET '))).toBe(true);
});

it('still waits for a service that gives no answer', async () => {
  let away = 2;
  const { client, slides } = service(() => {
    if (away-- > 0) throw new TypeError('Failed to fetch');
    return { id: 'one', elements: [] };
  });
  const opened = untilAvailable(() => client.load('deck'), () => true);
  await vi.advanceTimersByTimeAsync(3000);
  expect((await opened).slides.map(slide => slide.id)).toEqual(['one']);
  expect(slides()).toBe(3);
});
