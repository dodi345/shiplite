# Pustaka yang disalin

Engine tidak menggunakan npm. Kedua pustaka berikut disalin tanpa perubahan dari paket npm resminya untuk mengenkripsi secret
GitHub (`lib/sealed-box.js`), karena XSalsa20-Poly1305 dan BLAKE2b dengan hasil 24 byte tidak tersedia di Node.

| Folder | Paket | Versi | Lisensi | Digunakan untuk |
|---|---|---|---|---|
| `tweetnacl/` | [`tweetnacl`](https://www.npmjs.com/package/tweetnacl) | 1.0.3 | Unlicense | `box` (X25519, XSalsa20-Poly1305) |
| `noble-hashes/` | [`@noble/hashes`](https://www.npmjs.com/package/@noble/hashes) | 2.5.1 | MIT | `blake2b` dan berkas yang diimpornya |

`tweetnacl/package.json` ikut disalin. Tanpa berkas tersebut, Node membaca `nacl-fast.js` sebagai modul ES (karena
`engine/package.json` berisi `"type": "module"`), padahal `nacl-fast.js` menggunakan format CommonJS.

Jangan mengubah berkas pustaka tersebut. Untuk memperbaruinya, unduh paket dengan `npm pack`, salin berkas yang sama, lalu
perbarui versi di atas dan sha256 di bawah. `test/sealed-box.test.js` mencocokkan keduanya dan memastikan bahwa tidak ada berkas
lain di folder ini.

```
4f221aee6e072336700c408c68ab3b96a3fc09f6aebe6f48f1bd99e5ef13faec  noble-hashes/LICENSE
c96a6beb67b88468af0382109bad1bd81e1262a59d2bbbec389043c388d29f46  noble-hashes/_blake.js
42e514786ef8c7f68c07c9c421a3163541106fd1bec17b97ca3237335cce1807  noble-hashes/_md.js
7d77cd3ac53dff972d8b1287c179a704c073f1699c9b9ecb701bec6d37d29c04  noble-hashes/_u64.js
82f0c96f5340aa68ee1c8406c751dea6224077e4016ebe30143d28751649b0de  noble-hashes/blake2.js
5b3845842f4fb7c85cf33eb1071ed1d8db73a7405a72e17223c1d74b6e78f212  noble-hashes/utils.js
88d9b4eb60579c191ec391ca04c16130572d7eedc4a86daa58bf28c6e14c9bcd  tweetnacl/LICENSE
6bcd37a3b20dce913f82d4b23e4e2b661058b4b953df8a3f8c45d56ac4f72447  tweetnacl/nacl-fast.js
929dc634f6c254c5881612db9a4c52e2ef16cc1b3e3da3343b9e31e6cf037448  tweetnacl/package.json
```
