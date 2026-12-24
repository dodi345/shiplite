// A small app with a PostgreSQL database, written for release/e2e-database.sh. It has no answer to a lost connection: like
// many small apps it then ends, and only the server can start it again.
import http from "node:http";
import pg from "pg";

let database = null;
if (process.env.DATABASE_URL) {
  database = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await database.connect();
  await database.query("CREATE TABLE IF NOT EXISTS notes (id serial PRIMARY KEY, text text NOT NULL)");
}

/** The database as it answers now; null = the app has none. */
async function data() {
  if (database === null) return null;
  const { rows } = await database.query("SELECT version() AS server, current_database() AS name");
  const notes = await database.query("SELECT text FROM notes ORDER BY id");
  return { ...rows[0], notes: notes.rows.map(({ text }) => text) };
}

const server = http.createServer(async (request, response) => {
  const path = request.url;
  if (path === "/health") return response.end("ok\n");
  if (path?.startsWith("/add/") && database !== null) {
    await database.query("INSERT INTO notes (text) VALUES ($1)", [decodeURIComponent(path.slice("/add/".length))]);
  } else if (path !== "/data") {
    return response.end("<!doctype html><title>Arsip</title><h1>Arsip</h1>\n");
  }
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(await data()));
});
server.listen(Number(process.env.PORT ?? 3000), "127.0.0.1");
