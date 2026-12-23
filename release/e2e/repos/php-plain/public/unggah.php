<?php
// On purpose without a check of the file type, like many small apps: the server must not run what lands in uploads/.
if (!isset($_FILES['file']) || $_FILES['file']['error'] !== UPLOAD_ERR_OK) {
    http_response_code(400);
    exit('Unggahan gagal.');
}
$name = basename($_FILES['file']['name']);
if (!move_uploaded_file($_FILES['file']['tmp_name'], __DIR__ . '/uploads/' . $name)) {
    http_response_code(500);
    exit('Berkas tidak dapat disimpan.');
}
echo '/uploads/' . rawurlencode($name);
