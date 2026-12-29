import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, uploadSql } from "../../web/src/api";

/** The part of XMLHttpRequest that uploadSql uses. */
class FakeRequest {
  static last: FakeRequest;
  headers: Record<string, string> = {};
  upload: { onprogress?: (event: { loaded: number }) => void } = {};
  status = 0;
  response: unknown = null;
  onload = () => {};
  onerror = () => {};
  onabort = () => {};
  sent: unknown;
  address = "";
  constructor() {
    FakeRequest.last = this;
  }
  open(method: string, path: string) {
    this.address = `${method} ${path}`;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: unknown) {
    this.sent = body;
  }
  abort() {
    this.onabort();
  }
  answer(status: number, response: unknown) {
    Object.assign(this, { status, response });
    this.onload();
  }
}

beforeEach(() => {
  vi.stubGlobal("XMLHttpRequest", FakeRequest);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const FILE = new Blob(["CREATE TABLE a (b int);"]);
function start() {
  const stop = new AbortController();
  const sent: number[] = [];
  const answer = uploadSql("dtoko0001", FILE, {
    onSent: (bytes) => sent.push(bytes),
    signal: stop.signal,
  });
  return { answer, stop, sent, request: FakeRequest.last };
}

it("sends the file as it is and tells how far it is", async () => {
  const { answer, sent, request } = start();
  expect(request.address).toBe("POST /api/databases/dtoko0001/import/upload");
  expect(request.headers["content-type"]).toBe("application/octet-stream");
  expect(request.sent).toBe(FILE);
  request.upload.onprogress?.({ loaded: 7 });
  expect(sent).toEqual([7]);
  request.answer(200, { upload: "a".repeat(32), bytes: 23 });
  expect(await answer).toEqual({ upload: "a".repeat(32), bytes: 23 });
});

it("says why it was refused, also when a proxy in front of the panel answers", async () => {
  const refused = start();
  refused.request.answer(424, { error: "Ruang disk server tidak cukup." });
  await expect(refused.answer).rejects.toMatchObject({
    status: 424,
    message: "Ruang disk server tidak cukup.",
  });
  const proxy = start();
  proxy.request.answer(413, null);
  await expect(proxy.answer).rejects.toThrow("terlalu besar untuk dikirim melalui panel");
});

it("a broken connection is an error, and stopping it is not one of the panel", async () => {
  const broken = start();
  broken.request.onerror();
  await expect(broken.answer).rejects.toThrow("Unggahan terputus");
  const stopped = start();
  stopped.stop.abort();
  const error = await stopped.answer.catch((reason: unknown) => reason);
  expect(error).not.toBeInstanceOf(ApiError);
  expect((error as Error).name).toBe("AbortError");
});
