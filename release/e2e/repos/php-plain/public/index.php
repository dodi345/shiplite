<?php
require __DIR__ . '/../src/database.php';

session_start();
$database = database();

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    $_SESSION['name'] = $_POST['name'];
    $statement = $database->prepare('INSERT INTO messages (name, message) VALUES (?, ?)');
    $statement->execute([$_POST['name'], $_POST['message']]);
    header('Location: /', true, 303);
    exit;
}

$messages = $database->query('SELECT name, message FROM messages ORDER BY id')->fetchAll(PDO::FETCH_ASSOC);
?>
<!DOCTYPE html>
<html lang="id">
<head><meta charset="utf-8"><title>Buku tamu</title></head>
<body>
<h1>Buku tamu</h1>
<?php if (isset($_SESSION['name'])): ?>
<p>Selamat datang kembali, <?= htmlspecialchars($_SESSION['name']) ?>.</p>
<?php endif ?>
<p>Jumlah pesan: <?= count($messages) ?></p>
<ul>
<?php foreach ($messages as $row): ?>
<li><?= htmlspecialchars($row['name']) ?>: <?= htmlspecialchars($row['message']) ?></li>
<?php endforeach ?>
</ul>
<form method="post" action="/">
<input name="name" required> <input name="message" required> <button>Kirim</button>
</form>
<p><a href="/tentang.php">Tentang</a></p>
</body>
</html>
