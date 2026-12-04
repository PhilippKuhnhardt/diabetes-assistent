// Whether the page counts as offline (web/ui/lib.tsx api): the latest call that settled decides.
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, isOnline } from "../../web/ui/lib.tsx";

/** A fetch whose answers the test hands out by hand, in any order. */
function manualFetch() {
  const calls: { resolve: (response: Response) => void; reject: (error: Error) => void }[] = [];
  vi.stubGlobal(
    "fetch",
    () =>
      new Promise<Response>((resolve, reject) => {
        calls.push({ resolve, reject });
      }),
  );
  return calls;
}
const answer = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
const settle = (promise: Promise<unknown>) => promise.catch(() => null);

afterEach(() => vi.unstubAllGlobals());

describe("the connection state", () => {
  it("goes offline when a call gets no answer and online with the next answer", async () => {
    const calls = manualFetch();
    const failed = settle(api("/api/a"));
    calls[0].reject(new TypeError("Failed to fetch"));
    await failed;
    expect(isOnline()).toBe(false);
    const answered = api("/api/b");
    calls[1].resolve(answer());
    await answered;
    expect(isOnline()).toBe(true);
  });

  it("stays offline when a call sent before the failure answers after it", async () => {
    const calls = manualFetch();
    const older = api("/api/preview");
    const save = settle(api("/api/entry", { method: "POST", body: "{}" }));
    calls[1].reject(new TypeError("Failed to fetch"));
    await save;
    calls[0].resolve(answer());
    await older;
    expect(isOnline()).toBe(false);
  });
});
