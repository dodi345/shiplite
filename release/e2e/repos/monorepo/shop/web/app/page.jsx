// The page asks the backend inside the server, and tells the browser its public address.
export const dynamic = "force-dynamic";

export default async function Page() {
  // Both apps start at the same time, so the backend can still be missing.
  const answer = await fetch(`${process.env.API_URL}/api/produk`).then(
    (response) => response.json(),
    () => ({ nama: "belum ada" }),
  );
  return (
    <main data-api={process.env.NEXT_PUBLIC_API_URL}>
      <h1>Toko versi 1</h1>
      <p>Produk: {answer.nama}</p>
    </main>
  );
}
