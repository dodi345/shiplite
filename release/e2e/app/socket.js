// Kirim satu permintaan ke socket agent dan cetak jawabannya: node socket.js <path socket> '<permintaan JSON>'.
// Socket yang tidak boleh dibuka: kode kesalahannya yang dicetak (mis. EACCES).
"use strict";
const net = require("node:net");

const [path, request] = process.argv.slice(2);
let answer = "";
const socket = net.connect(path);
socket.on("connect", () => socket.end(`${request}\n`));
socket.on("data", (chunk) => {
  answer += chunk;
});
socket.on("error", (error) => {
  console.log(`ditolak ${error.code}`);
});
socket.on("end", () => {
  const { ok, data, error } = JSON.parse(answer);
  console.log(ok ? `diterima ${Array.isArray(data) ? data.length : 1}` : `dijawab ${error}`);
});
