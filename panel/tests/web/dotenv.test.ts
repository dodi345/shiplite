import { expect, it } from "vitest";
import { envNameProblem, parseDotenv } from "../../web/src/lib/dotenv";

const lines = (text: string) => parseDotenv(text).problems.map(({ line }) => line);

it("komentar, baris kosong, CRLF, export, dan nilai kosong", () => {
  expect(
    parseDotenv(
      '\uFEFF# basis data\r\n\r\nDATABASE_PATH=/data/app.db\r\n  export JWT_SECRET=abc \r\nKOSONG=\r\nKOSONG_KUTIP=""\r\n  # selesai',
    ),
  ).toEqual({
    values: { DATABASE_PATH: "/data/app.db", JWT_SECRET: "abc", KOSONG: "", KOSONG_KUTIP: "" },
    problems: [],
    notes: [],
  });
  expect(parseDotenv("")).toEqual({ values: {}, problems: [], notes: [] });
  expect(parseDotenv("# hanya komentar\n")).toEqual({ values: {}, problems: [], notes: [] });
});

it('kutip tunggal apa adanya, kutip ganda dengan \\" dan \\\\, seperti berkas .env di server', () => {
  expect(
    parseDotenv(
      [
        "TUNGGAL='a \\n \"b\" # c'",
        'GANDA="kata \\"dalam\\" C:\\\\data # bukan komentar"',
        'KUNCI="-----BEGIN KEY-----\\nabc\\n-----END KEY-----\\n"',
        'SPASI="  tepi  " # komentar',
        'DOLAR="harga \\$5 $VAR"',
        'TENGAH=a"b"c',
      ].join("\n"),
    ),
  ).toEqual({
    values: {
      TUNGGAL: 'a \\n "b" # c',
      GANDA: 'kata "dalam" C:\\data # bukan komentar',
      KUNCI: "-----BEGIN KEY-----\\nabc\\n-----END KEY-----\\n",
      SPASI: "  tepi  ",
      DOLAR: "harga $5 $VAR",
      TENGAH: 'a"b"c',
    },
    problems: [],
    notes: [
      { line: 3, message: "KUNCI: \\n disimpan sebagai dua karakter, bukan sebagai baris baru." },
    ],
  });
});

it("' # komentar' hanya di luar kutip; # tanpa spasi, '=' di dalam nilai, dan $VAR disimpan apa adanya", () => {
  expect(
    parseDotenv(
      "WARNA=#fff\nSANDI=a#b\nURL=https://x.example.com/?a=1&b=2== # catatan\nHOME_DIR=$HOME/$USER\nHANYA= # komentar\nJARAK = nilai dengan spasi\nJALUR=C:\\data",
    ),
  ).toEqual({
    values: {
      WARNA: "#fff",
      SANDI: "a#b",
      URL: "https://x.example.com/?a=1&b=2==",
      HOME_DIR: "$HOME/$USER",
      HANYA: "",
      JARAK: "nilai dengan spasi",
      JALUR: "C:\\data",
    },
    problems: [],
    notes: [],
  });
});

it("kutip yang tidak ditutup dan nilai beberapa baris dilaporkan sekali, di baris awalnya", () => {
  const pem =
    'A=1\nKUNCI="-----BEGIN KEY-----\nMIIEow=\nQyNTUxOQ==\n-----END KEY-----"\nB=2\nC=\'belum ditutup\nD=4';
  expect(lines(pem)).toEqual([2, 7]);
  expect(lines('A="tidak ditutup')).toEqual([1]);
  // Baris berikutnya tetap diperiksa, jadi semua masalah terlihat sekaligus.
  expect(lines('A="tidak ditutup\nB=2\n9X=3')).toEqual([1, 3]);
});

it("bentuk lain yang tidak didukung ditolak, bukan ditebak", () => {
  expect(lines("BUKAN PASANGAN\n=nilai\n1A=x\nA-B=x\nA B=x\nexport\nOK=1")).toEqual([
    1, 2, 3, 4, 5, 6,
  ]);
  expect(lines("A='it's'\nB=\"x\"y\nC=`perintah`")).toEqual([1, 2, 3]);
  // Sah sebagai nama variabel, tetapi ditolak panel dan mudah hilang di objek JavaScript.
  expect(lines("__proto__=1\nconstructor=2\nprototype=3")).toEqual([1, 2, 3]);
});

it("nama ganda dilaporkan dengan kedua nomor barisnya", () => {
  const { problems } = parseDotenv("A=1\nB=2\nA=3");
  expect(problems).toEqual([{ line: 3, message: "A sudah ditulis di baris 1." }]);
});

it("pesan masalah tidak pernah memuat isi baris selain nama yang sah", () => {
  const { problems } = parseDotenv(
    "rahasia-sekali\n9rahasia-sekali=rahasia-sekali\nA=\"rahasia-sekali\nB='x'rahasia-sekali",
  );
  expect(problems).toHaveLength(4);
  expect(JSON.stringify(problems)).not.toContain("rahasia-sekali");
});

it("aturan nama yang sama dipakai untuk satu variabel yang diketik", () => {
  expect(envNameProblem("DATABASE_URL")).toBeNull();
  for (const name of ["", "9A", "A-B", "A B", "__proto__", "prototype"])
    expect(envNameProblem(name)).not.toBeNull();
});

it("\\n disebut hanya jika di dalam kutip ganda dan bukan garis miring yang di-escape", () => {
  const { notes } = parseDotenv('A=x\\ny\nB=\'x\\ny\'\nC="x\\\\ny"\nD="x\\ny rahasia"');
  expect(notes.map(({ line }) => line)).toEqual([4]);
  expect(JSON.stringify(notes)).not.toContain("rahasia");
});
