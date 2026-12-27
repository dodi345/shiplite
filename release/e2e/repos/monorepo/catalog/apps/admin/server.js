import { rupiah } from "@catalog/harga";
import express from "express";

const app = express();
app.get("/", (_, response) => response.send("admin versi 1"));
app.get("/api/harga", (_, response) => response.json({ harga: rupiah(15000) }));
app.listen(process.env.PORT, "127.0.0.1");
