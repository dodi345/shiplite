import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { limitSlowBodies } from "../src/slow-requests.js";

let server: http.Server;
afterEach(() => {
  server.closeAllConnections();
  server.close();
});

const listen = async (handler: http.RequestListener) => {
  server = http.createServer(handler);
  limitSlowBodies(server, 100);
  server.listen(0, "127.0.0.1");
  await vi.waitFor(() => expect(server.address()).not.toBeNull());
  return (server.address() as AddressInfo).port;
};
/** The status, or "cut"; `body` null = the rest never comes. */
const ask = (port: number, path: string, body: string | null) =>
  new Promise<number | "cut">((resolve) => {
    const request = http.request(
      { port, host: "127.0.0.1", path, method: "POST", headers: { "content-length": "10" } },
      (answer) => resolve(answer.statusCode ?? 0),
    );
    request.on("error", () => resolve("cut"));
    if (body === null) request.write("x");
    else request.end(body);
  });

it("a body that does not end is cut off, except on the route that takes a file", async () => {
  const port = await listen((request, response) => {
    request.resume().on("end", () => response.end());
  });
  const upload = ask(port, "/api/databases/dtoko0001/import/upload", null);
  expect(await ask(port, "/api/login", null)).toBe("cut");
  expect(await ask(port, "/api/login", "0123456789")).toBe(200);
  const still = new Promise((resolve) => setTimeout(resolve, 200, "still busy"));
  expect(await Promise.race([upload, still])).toBe("still busy");
});

it("an answer that takes longer than that is not cut off", async () => {
  const port = await listen((request, response) => {
    request.resume();
    setTimeout(() => response.end(), 300);
  });
  expect(await ask(port, "/api/doors/domain", "0123456789")).toBe(200);
});
