<?php
// App for release/e2e-upgrade.sh: every request writes to shared/data, which is backed up.
file_put_contents(__DIR__ . '/../data/visits.txt', date('c') . "\n", FILE_APPEND);
header('Content-Type: application/json');
if (in_array($_SERVER['REQUEST_URI'], ['/data', '/add'], true)) {
    // The number of rows in each database that the app has variables for; /add makes one more in all of them.
    $rows = [];
    foreach (['DB' => 'mysql', 'PG' => 'pgsql'] as $prefix => $driver) {
        [$host, $port, $name, $user, $password] = array_map(fn ($part) => getenv("{$prefix}_{$part}"), ['HOST', 'PORT', 'DATABASE', 'USERNAME', 'PASSWORD']);
        if ($host === false) {
            continue;
        }
        $database = new PDO("$driver:host=$host;port=$port;dbname=$name", $user, $password);
        $database->exec('CREATE TABLE IF NOT EXISTS visits (at varchar(40))');
        if ($_SERVER['REQUEST_URI'] === '/add') {
            $database->exec("INSERT INTO visits VALUES ('" . date('c') . "')");
        }
        $rows[$driver] = (int) $database->query('SELECT count(*) FROM visits')->fetchColumn();
    }
    echo json_encode($rows);
    exit;
}
echo json_encode(['ok' => true, 'release' => basename(realpath(__DIR__ . '/..'))]);
