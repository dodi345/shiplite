<?php
// App for release/e2e-upgrade.sh: every request writes to shared/data, which is backed up.
file_put_contents(__DIR__ . '/../data/visits.txt', date('c') . "\n", FILE_APPEND);
header('Content-Type: application/json');
echo json_encode(['ok' => true, 'release' => basename(realpath(__DIR__ . '/..'))]);
